const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const knex = require('knex');
const { Model } = require('objection');

if (process.env.TEST_MYSQL === '1') {
  if (!/^verify_[a-z0-9_]+$/.test(process.env.DB_DATABASE || '')) {
    throw new Error('MySQL tests require an explicit empty verify_* database');
  }
  process.env.DB_CLIENT = 'mysql2';
} else {
  process.env.DB_CLIENT = 'sqlite3';
  process.env.DATABASE_PATH = ':memory:';
}
const db = knex(require('../knexfile').test);
Model.knex(db);
before(async () => {
  if (process.env.TEST_MYSQL === '1') {
    const [tables] = await db.raw('SHOW TABLES');
    assert.equal(tables.length, 0, 'Refusing to test against a populated database');
  }
});
after(() => db.destroy());

const User = require('../models/User');
const Device = require('../models/Device');
const DeviceGroup = require('../models/DeviceGroup');
const Firmware = require('../models/Firmware');
const LoginBlock = require('../models/LoginBlock');
const { registerManifestRequest } = require('../services/deviceService');
const { activeFirmwareForGroup } = require('../services/firmwareService');

test('migrations, devices, firmware, dates and existing passwords work', async () => {
  await db.migrate.latest();
  process.env.DEFAULT_ADMIN_EMAIL = 'test@example.invalid';
  process.env.DEFAULT_ADMIN_PASSWORD = 'must-not-overwrite-existing';
  const user = await User.query().insert({ email: process.env.DEFAULT_ADMIN_EMAIL, name: 'Keep name', password_hash: 'keep-existing-hash' });
  await db.seed.run();
  const preserved = await User.query().findById(user.id);
  assert.equal(preserved.password_hash, 'keep-existing-hash');
  assert.equal(preserved.name, 'Keep name');
  const request = { query: { mac: '00:11:22:33:44:55', familyId: 'pump' }, headers: {}, socket: { remoteAddress: '127.0.0.1' }, method: 'GET', path: '/manifest' };
  const result = await registerManifestRequest(request, 'esp8266');
  assert.equal(result.ok, true);
  const group = await DeviceGroup.query().insert({ family_id: 'pump', board: 'esp8266' });
  await Device.query().patchAndFetchById(result.device.id, { device_group_id: group.id });
  const firmware = await Firmware.query().insert({ device_group_id: group.id, version: '1.0', original_name: 'test.bin', stored_name: 'test.bin', storage_path: '/not-a-real-file/test.bin', size: 1, active: true });
  assert.equal((await activeFirmwareForGroup(group.id)).id, firmware.id);
  const until = new Date('2026-09-23T20:00:00.000Z');
  const block = await LoginBlock.query().insert({ ip: '127.0.0.1', failed_attempts: 3, blocked_until: until });
  assert.equal(new Date((await LoginBlock.query().findById(block.id)).blocked_until).getTime(), until.getTime());
  assert.equal((await db.migrate.latest())[1].length, 0);
  await DeviceGroup.query().deleteById(group.id);
  assert.equal(await Firmware.query().findById(firmware.id), undefined);
  assert.equal((await Device.query().findById(result.device.id)).device_group_id, null);
});

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { saveFirmware, deleteFirmware, activeFirmwareForDevice } = require('../services/firmwareService');

async function uploadFixture(root, name, marker) {
  const filePath = path.join(root, name);
  const content = Buffer.from([0xe9, marker]);
  await fs.writeFile(filePath, content);
  return { path: filePath, originalname: name, size: content.length };
}

async function httpFixture() {
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use(require('express-session')({ secret: 'isolated-test-session', resave: false, saveUninitialized: false }));
  app.use(require('connect-flash')());
  app.use((req, res, next) => {
    res.locals.flash = { success: req.flash('success'), error: req.flash('error'), info: req.flash('info') };
    res.locals.user = req.session.user || null;
    next();
  });
  app.use('/api', require('../routes/api'));
  app.use('/', require('../routes/web'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('exclusive OTA release changes only its selected device through upload, manifest and binary', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ota-scope-test-'));
  process.env.FIRMWARE_STORAGE_PATH = root;
  const { server, base } = await httpFixture();
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  const group = await DeviceGroup.query().insert({ family_id: 'isolated-family', board: 'esp32c3-super-mini' });
  const otherGroup = await DeviceGroup.query().insert({ family_id: 'other-family', board: 'esp32c3-super-mini' });
  const target = await Device.query().insert({ mac: '00:00:00:00:00:01', family_id: group.family_id, board: group.board, device_group_id: group.id });
  const untouched = await Device.query().insert({ mac: '00:00:00:00:00:02', family_id: group.family_id, board: group.board, device_group_id: group.id });
  const outsider = await Device.query().insert({ mac: '00:00:00:00:00:03', family_id: otherGroup.family_id, board: otherGroup.board, device_group_id: otherGroup.id });
  const general = await saveFirmware(group, await uploadFixture(root, 'general.bin', 10), '1.0');
  const override = await saveFirmware(group, await uploadFixture(root, 'exclusive.bin', 20), '1.1', String(target.id));

  await t.test('target publication preserves the active general release', async () => {
    assert.equal(Number((await Firmware.query().findById(general.id)).active), 1);
    assert.equal((await activeFirmwareForGroup(group.id)).id, general.id);
    assert.equal((await activeFirmwareForDevice(target)).id, override.id);
    assert.equal((await activeFirmwareForDevice(untouched)).id, general.id);
  });

  await t.test('manifest and downloaded bytes agree for target and untouched MAC', async () => {
    for (const [device, version, marker] of [[target, '1.1', 20], [untouched, '1.0', 10]]) {
      const query = new URLSearchParams({ mac: device.mac, familyId: group.family_id, CURRENT_OTA_VERSION: '1.0' });
      const response = await fetch(`${base}/api/firmware/${group.board}/manifest.json?${query}`);
      assert.equal(response.status, 200);
      const manifest = await response.json();
      assert.equal(manifest.version, version);
      const binary = await fetch(manifest.binaryUrl);
      assert.equal(binary.status, 200);
      assert.deepEqual(Buffer.from(await binary.arrayBuffer()), Buffer.from([0xe9, marker]));
    }
  });

  await t.test('rejects malformed, missing and cross-group targets without replacing releases', async () => {
    for (const id of ['0', '-1', '1.5', '1e0', 'abc', [], {}, [String(target.id)], '999999', String(outsider.id)]) {
      await assert.rejects(saveFirmware(group, await uploadFixture(root, 'invalid.bin', 30), 'bad', id), /device|destino|MAC/i);
    }
    assert.equal((await activeFirmwareForGroup(group.id)).id, general.id);
    assert.equal((await activeFirmwareForDevice(target)).id, override.id);
  });

  await t.test('authenticated multipart upload carries target scope and UI displays it', async () => {
    const bcrypt = require('bcrypt');
    await User.query().insert({ email: 'scope@example.invalid', name: 'Scope test', password_hash: await bcrypt.hash('isolated-password', 4) });
    const login = await fetch(`${base}/sign-in`, { method: 'POST', body: new URLSearchParams({ email: 'scope@example.invalid', password: 'isolated-password' }), redirect: 'manual' });
    assert.equal(login.headers.get('location'), '/admin');
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const form = new FormData();
    form.set('version', '1.2'); form.set('targetDeviceId', String(target.id));
    form.set('firmware', new Blob([Buffer.from([0xe9, 40])]), 'http-exclusive.bin');
    const published = await fetch(`${base}/admin/groups/${group.id}/firmware`, { method: 'POST', body: form, headers: { cookie }, redirect: 'manual' });
    assert.equal(published.status, 302);
    assert.equal((await activeFirmwareForDevice(target)).version, '1.2');
    assert.equal((await activeFirmwareForDevice(untouched)).version, '1.0');
    const page = await fetch(`${base}/admin/groups/${group.id}`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /name="targetDeviceId"/);
    assert.match(html, /Exclusivo/);
    assert.match(html, /00:00:00:00:00:01/);
    const invalid = new FormData();
    invalid.set('version', 'must-not-be-published'); invalid.set('targetDeviceId', String(outsider.id));
    invalid.set('firmware', new Blob([Buffer.from([0xe9, 99])]), 'invalid-target.bin');
    await fetch(`${base}/admin/groups/${group.id}/firmware`, { method: 'POST', body: invalid, headers: { cookie }, redirect: 'manual' });
    assert.equal((await activeFirmwareForDevice(target)).version, '1.2');
    assert.equal((await activeFirmwareForDevice(untouched)).version, '1.0');
    assert.equal(await Firmware.query().findOne({ version: 'must-not-be-published' }), undefined);
    const dashboard = await fetch(`${base}/admin`, { headers: { cookie } });
    assert.equal(dashboard.status, 200);
    assert.match(await dashboard.text(), /1 exclusivo\(s\)/);
  });

  await t.test('new general release preserves override, deletion restores only its scope', async () => {
    const exclusive = await activeFirmwareForDevice(target);
    const newGeneral = await saveFirmware(group, await uploadFixture(root, 'new-general.bin', 50), '2.0');
    assert.equal((await activeFirmwareForDevice(target)).id, exclusive.id);
    assert.equal((await activeFirmwareForDevice(untouched)).id, newGeneral.id);
    await deleteFirmware(group, exclusive.id);
    assert.equal((await activeFirmwareForDevice(target)).id, override.id);
    assert.equal((await activeFirmwareForDevice(untouched)).id, newGeneral.id);
    await deleteFirmware(group, override.id);
    assert.equal((await activeFirmwareForDevice(target)).id, newGeneral.id);
    await deleteFirmware(group, newGeneral.id);
    assert.equal((await activeFirmwareForDevice(untouched)).id, general.id);
  });

  await t.test('moving or deleting the target never exposes its release to another device', async () => {
    const exclusive = await saveFirmware(group, await uploadFixture(root, 'delete-scope.bin', 60), '3.0', String(target.id));
    const otherGeneral = await saveFirmware(otherGroup, await uploadFixture(root, 'other-group.bin', 70), '7.0');
    const moved = await Device.query().patchAndFetchById(target.id, { device_group_id: otherGroup.id, family_id: otherGroup.family_id });
    assert.equal((await activeFirmwareForDevice(moved)).id, otherGeneral.id);
    assert.equal((await activeFirmwareForDevice(untouched)).id, general.id);
    await Device.query().deleteById(target.id);
    assert.equal(await Firmware.query().findById(exclusive.id), undefined);
    assert.equal((await activeFirmwareForDevice(untouched)).id, general.id);
  });

  await t.test('unassigned or changed-family devices still cannot download any group firmware', async () => {
    const query = new URLSearchParams({ mac: untouched.mac, familyId: 'changed-family' });
    const manifest = await fetch(`${base}/api/firmware/${group.board}/manifest.json?${query}`);
    assert.equal(manifest.status, 404);
    assert.equal((await Device.query().findById(untouched.id)).device_group_id, null);
    const binary = await fetch(`${base}/api/firmware/${group.board}/binary?mac=${untouched.mac}`);
    assert.equal(binary.status, 404);
  });
});

test('exclusive release does not unblock another device when the group has no general firmware', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ota-blocked-test-'));
  process.env.FIRMWARE_STORAGE_PATH = root;
  const { server, base } = await httpFixture();
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  const group = await DeviceGroup.query().insert({ family_id: 'no-general', board: 'esp32c3-super-mini' });
  const target = await Device.query().insert({ mac: '00:00:00:00:01:01', family_id: group.family_id, board: group.board, device_group_id: group.id });
  const sibling = await Device.query().insert({ mac: '00:00:00:00:01:02', family_id: group.family_id, board: group.board, device_group_id: group.id });
  await saveFirmware(group, await uploadFixture(root, 'exclusive-only.bin', 80), '8.0', target.id);
  const query = new URLSearchParams({ mac: sibling.mac, familyId: group.family_id });
  assert.equal((await fetch(`${base}/api/firmware/${group.board}/manifest.json?${query}`)).status, 404);
  assert.equal((await fetch(`${base}/api/firmware/${group.board}/binary?mac=${sibling.mac}`)).status, 404);
  assert.equal((await fetch(`${base}/api/firmware/wrong-board/binary?mac=${target.mac}`)).status, 404);
  assert.equal((await activeFirmwareForDevice(target)).version, '8.0');
});

test('migration rollback discards exclusives and upgrade preserves all legacy general firmware data', async () => {
  const migration = '20261130000100_add_firmware_target_device.js';
  const exclusiveIds = (await Firmware.query().whereNotNull('target_device_id')).map(row => row.id);
  const generalBefore = (await Firmware.query().whereNull('target_device_id').orderBy('id')).map(({ target_device_id, ...row }) => row);
  assert.ok(exclusiveIds.length > 0);
  await db.migrate.down({ name: migration });
  for (const id of exclusiveIds) assert.equal(await Firmware.query().findById(id), undefined);
  assert.deepEqual((await Firmware.query().orderBy('id')).map(row => ({ ...row })), generalBefore);
  await db.migrate.latest();
  assert.deepEqual((await Firmware.query().orderBy('id')).map(({ target_device_id, ...row }) => {
    assert.equal(target_device_id, null);
    return row;
  }), generalBefore);
});

test('exact family and board enroll at first contact or on a later manifest, without creating groups', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ota-enroll-'));
  process.env.FIRMWARE_STORAGE_PATH = root;
  const { server, base } = await httpFixture();
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  const family = 'entry-hub-intelbras-gateway-ss3532mf';
  const board = 'esp32-devkit';
  const mac = '00:00:00:00:10:11';
  const request = (id = mac, familyId = family, target = board) => fetch(
    base + '/api/firmware/' + target + '/manifest.json?' + new URLSearchParams({
      mac: id, familyId, CURRENT_OTA_VERSION: 'bootstrap-0.1.9', integrity: '1'
    })
  );
  await DeviceGroup.query().insert({ family_id: family, board: 'esp32c3-super-mini' });
  assert.equal((await (await request()).json()).code, 'group_missing');
  assert.equal(await DeviceGroup.query().findOne({ family_id: family, board }), undefined);
  const group = await DeviceGroup.query().insert({ family_id: family, board });
  assert.equal((await (await request()).json()).code, 'release_missing');
  const device = await Device.query().findOne({ mac });
  assert.equal(device.device_group_id, group.id);
  assert.equal((await (await request('00:00:00:00:10:22', family.toUpperCase())).json()).code, 'group_missing');
  await saveFirmware(group, await uploadFixture(root, 'old.bin', 10), '0.9.0');
  assert.equal((await (await request()).json()).code, 'image_incompatible');
  const legacy = await fetch(base + '/api/firmware/' + board + '/manifest.json?' + new URLSearchParams({mac, familyId:family}));
  assert.equal((await legacy.json()).version, '0.9.0');
  async function publish(version, deviceId = null) {
    const originalname = version + '.bin';
    const file = path.join(root, originalname);
    const content = Buffer.concat([Buffer.from([0xe9]), Buffer.from('EH-GATEWAY-1|' + family + '|' + board + '|' + version + '|')]);
    await fs.writeFile(file, content);
    const release = await saveFirmware(group, { path:file, originalname, size:content.length }, version, deviceId);
    return {release, content};
  }
  const {release:general} = await publish('1.0.0');
  const {release:exclusive,content} = await publish('1.1.0',device.id);
  const manifest = await (await request()).json();
  assert.equal(manifest.release, String(exclusive.id));
  assert.equal(manifest.size, content.length);
  assert.equal(manifest.sha256, require('node:crypto').createHash('sha256').update(content).digest('hex'));
  assert.equal((await fetch(manifest.binaryUrl)).status, 200);
  const second = await (await request('00:00:00:00:10:33')).json();
  assert.equal(second.release, String(general.id));
  await publish('1.2.0');
  assert.equal((await fetch(second.binaryUrl)).status, 409);
  assert.equal((await fetch(manifest.binaryUrl)).status, 200);
  assert.equal((await request(mac, family, 'esp32s3')).status, 404);
  assert.equal((await Device.query().findById(device.id)).device_group_id, null);
  assert.equal((await fetch(manifest.binaryUrl)).status, 404);
});
