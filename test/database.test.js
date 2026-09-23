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
