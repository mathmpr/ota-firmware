const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const Device = require('../models/Device');
const { registerManifestRequest, normalizeMac } = require('../services/deviceService');
const { activeFirmwareForDevice } = require('../services/firmwareService');

function baseUrl(req) {
  const forwardedProto = req.get('x-forwarded-proto');
  const protocol = forwardedProto || req.protocol;
  return `${protocol}://${req.get('host')}`;
}

function binaryQuery(device, release) {
  const params = new URLSearchParams();
  params.set('mac', device.mac);
  if (release) params.set('release', String(release));
  return params.toString();
}

function firmwareBasePath(req) {
  return req.originalUrl.startsWith('/api/') ? '/api/firmware' : '/firmware';
}

module.exports = {
  manifest: async (req, res) => {
    const board = String(req.params.board || '').trim().toLowerCase();
    res.setHeader('Cache-Control', 'private, no-store');
    const registered = await registerManifestRequest(req, board);
    if (!registered.ok) {
      res.status(registered.status).json({ error: registered.error });
      return;
    }

    if (!registered.device.device_group_id) {
      res.status(404).json({
        code: 'group_missing',
        error: 'Device is not assigned to a firmware group yet.',
        mac: registered.device.mac,
        familyId: registered.device.family_id,
        board: registered.device.board
      });
      return;
    }

    const firmware = await activeFirmwareForDevice(registered.device);
    if (!firmware) {
      res.status(404).json({
        code: 'release_missing',
        error: 'No firmware available for this device group yet.',
        mac: registered.device.mac,
        familyId: registered.device.family_id,
        board: registered.device.board
      });
      return;
    }

    // Bootstrap requests a pinned, integrity-checked artifact. Preserve the
    // original manifest and URLs for existing MiniCore installations.
    const pinned = req.query.integrity === '1';
    let metadata = {};
    if (pinned) {
      if (firmware.size <= 0 || firmware.size > 0x180000) {
        return res.status(409).json({ code: 'size_incompatible' });
      }
      const bytes = await readFile(firmware.storage_path);
      if (bytes.length !== firmware.size) return res.status(503).json({ code: 'file_incomplete' });
      // A legacy release can share the group but lack the Bootstrap handoff.
      // Reject it here before a board repeatedly writes an unusable image to flash.
      const family = registered.device.family_id;
      if (/^entry-hub-(intelbras|hikvision)-gateway-/.test(family)) {
        const marker = 'EH-GATEWAY-1|' + family + '|' + board + '|' + firmware.version + '|';
        if (!bytes.includes(Buffer.from(marker))) {
          return res.status(409).json({ code: 'image_incompatible' });
        }
      }
      metadata = {
        release: String(firmware.id),
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      };
    }
    res.json({
      ...metadata,
      version: firmware.version,
      binaryUrl: `${baseUrl(req)}${firmwareBasePath(req)}/${board}/binary?${binaryQuery(registered.device, pinned && firmware.id)}`,
      mac: registered.device.mac,
      familyId: registered.device.family_id,
      board
    });
  },

  binary: async (req, res) => {
    const mac = normalizeMac(req.query.mac || req.headers['x-device-mac']);
    if (!mac) {
      res.status(400).json({ error: 'MAC address is required.' });
      return;
    }

    const board = String(req.params.board || '').trim().toLowerCase();
    const device = await Device.query().findOne({ mac });
    if (!device) {
      res.status(404).json({ error: 'Device not registered.' });
      return;
    }

    if (!device.device_group_id || device.board !== board) {
      res.status(404).json({ error: 'Device is not registered for this board.' });
      return;
    }

    const firmware = await activeFirmwareForDevice(device);
    if (!firmware) {
      res.status(404).json({ error: 'No firmware available for this device group yet.' });
      return;
    }

    res.setHeader('Cache-Control', 'private, no-store');
    if (req.query.release !== undefined && req.query.release !== String(firmware.id)) {
      return res.status(409).json({ code: 'release_changed' });
    }
    res.type('application/octet-stream');
    res.setHeader('Content-Length', String(firmware.size));
    res.setHeader('Content-Disposition', `attachment; filename="${firmware.original_name}"`);
    res.sendFile(firmware.storage_path);
  }
};
