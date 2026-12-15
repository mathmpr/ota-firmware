const fs = require('fs/promises');
const path = require('path');
const { randomUUID } = require('crypto');
const Firmware = require('../models/Firmware');
const DeviceGroup = require('../models/DeviceGroup');
const Device = require('../models/Device');
const { readEntryHubRelease } = require('./entryHubRelease');

function storageRoot() {
  return path.resolve(process.env.FIRMWARE_STORAGE_PATH || path.join(__dirname, '..', 'storage', 'firmwares'));
}

function maxFirmwareSizeForBoard(board) {
  const normalizedBoard = String(board || '').trim().toLowerCase();
  if (normalizedBoard === 'esp8266') {
    return 470 * 1024;
  }

  return null;
}

async function activeFirmwareForGroup(groupId) {
  return Firmware.query()
    .where({ device_group_id: groupId, active: true })
    .whereNull('target_device_id')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .first();
}

async function activeFirmwareForDevice(device) {
  if (!device.device_group_id) return undefined;

  const exclusive = await Firmware.query()
    .where({ device_group_id: device.device_group_id, target_device_id: device.id, active: true })
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .first();

  return exclusive || activeFirmwareForGroup(device.device_group_id);
}

function targetId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Device de destino invalido.');
  }
  return Number(value);
}

function inScope(query, targetDeviceId) {
  return targetDeviceId === null ? query.whereNull('target_device_id') : query.where({ target_device_id: targetDeviceId });
}

async function moveUploadedFile(sourcePath, targetPath) {
  try {
    await fs.rename(sourcePath, targetPath);
  } catch (error) {
    if (error.code !== 'EXDEV') {
      throw error;
    }

    await fs.copyFile(sourcePath, targetPath);
    await fs.unlink(sourcePath);
  }
}

async function saveFirmware(group, file, version, targetDeviceId) {
  const selectedDeviceId = targetId(targetDeviceId);
  const cleanVersion = String(version || '').trim();
  if (!cleanVersion) {
    throw new Error('Version is required.');
  }
  if (!file) {
    throw new Error('Firmware binary is required.');
  }

  if (selectedDeviceId !== null && !await Device.query().findOne({ id: selectedDeviceId, device_group_id: group.id })) {
    throw new Error('Device de destino nao pertence a este grupo.');
  }

  const handle = await fs.open(file.path, 'r');
  const header = Buffer.alloc(1);
  const { bytesRead } = await handle.read(header, 0, 1, 0);
  await handle.close();
  if (bytesRead !== 1 || header[0] !== 0xE9) {
    await fs.unlink(file.path).catch(() => {});
    throw new Error('Invalid ESP firmware binary. Expected a .bin file starting with magic byte 0xE9.');
  }

  const maxSize = maxFirmwareSizeForBoard(group.board);
  if (maxSize !== null && file.size > maxSize) {
    await fs.unlink(file.path).catch(() => {});
    throw new Error(`Firmware is too large for ${group.board}. Max: ${maxSize} bytes. Received: ${file.size} bytes.`);
  }

  return publish([{ group, file }], cleanVersion, selectedDeviceId);
}

// Use one transaction for all targets. The manifest reader orders groups by
// chip so concurrent releases take row locks in the same order.
async function publish(entries, version, selectedDeviceId) {
  const moved = [];
  try {
    return await Firmware.transaction(async trx => {
      let saved;
      for (const entry of entries) {
        let group;
        if (entry.group) {
          group = await DeviceGroup.query(trx).findById(entry.group.id).forUpdate();
          if (!group || group.family_id !== entry.group.family_id || group.board !== entry.group.board) {
            throw new Error('O grupo mudou. Confira o destino e tente novamente.');
          }
        } else {
          const pair = { family_id: entry.family_id, board: entry.board };
          group = await DeviceGroup.query(trx).findOne(pair).forUpdate();
          if (!group) group = await DeviceGroup.query(trx).insert(pair);
          if (group.family_id !== pair.family_id || group.board !== pair.board) {
            throw new Error('Grupo incompatível para ' + pair.board + '.');
          }
          if (await Firmware.query(trx).findOne({ device_group_id: group.id, version }).whereNull('target_device_id')) {
            throw new Error('Essa versão geral já existe para ' + pair.board + '.');
          }
        }
        if (selectedDeviceId !== null && !await Device.query(trx).findOne({ id: selectedDeviceId, device_group_id: group.id }).forUpdate()) {
          throw new Error('Device de destino nao pertence a este grupo.');
        }

        const { file } = entry;
        const dir = path.join(storageRoot(), 'groups', String(group.id));
        const extension = path.extname(file.originalname || '') || '.bin';
        const storedName = 'firmware-' + randomUUID() + extension;
        const targetPath = path.join(dir, storedName);
        await fs.mkdir(dir, { recursive: true });
        moved.push(targetPath);
        await moveUploadedFile(file.path, targetPath);
        await inScope(Firmware.query(trx).where({ device_group_id: group.id, active: true }), selectedDeviceId)
          .patch({ active: false, updated_at: new Date() });
        saved = await Firmware.query(trx).insert({
          device_group_id: group.id,
          target_device_id: selectedDeviceId,
          version,
          original_name: file.originalname || storedName,
          stored_name: storedName,
          storage_path: targetPath,
          size: file.size,
          active: true
        });
      }
      return saved;
    });
  } catch (error) {
    await Promise.all(moved.map(name => fs.unlink(name).catch(() => {})));
    throw error;
  }
}

async function publishEntryHubRelease(files) {
  const { product, version, artifacts } = await readEntryHubRelease(files);
  await publish(artifacts, version, null);
  return { product, version };
}

async function deleteFirmware(group, firmwareId) {
  const firmware = await Firmware.transaction(async (trx) => {
    await DeviceGroup.query(trx).findById(group.id).forUpdate();
    const existing = await Firmware.query(trx).findOne({ id: firmwareId, device_group_id: group.id });
    if (!existing) throw new Error('Firmware nao encontrado para este grupo.');
    await Firmware.query(trx).deleteById(existing.id);
    if (existing.active) {
      const latest = await inScope(Firmware.query(trx).where({ device_group_id: group.id }), existing.target_device_id)
        .orderBy('created_at', 'desc').orderBy('id', 'desc').first();
      if (latest) await Firmware.query(trx).patchAndFetchById(latest.id, { active: true, updated_at: new Date() });
    }
    return existing;
  });

  try {
    await fs.unlink(firmware.storage_path);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

async function deleteGroup(group) {
  const firmwares = await Firmware.query().where({ device_group_id: group.id });

  for (const firmware of firmwares) {
    try {
      await fs.unlink(firmware.storage_path);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  await DeviceGroup.query().deleteById(group.id);
  await fs.rm(path.join(storageRoot(), 'groups', String(group.id)), {
    recursive: true,
    force: true
  });
}

module.exports = {
  activeFirmwareForGroup,
  activeFirmwareForDevice,
  deleteFirmware,
  deleteGroup,
  saveFirmware,
  publishEntryHubRelease,
  storageRoot
};
