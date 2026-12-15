const Device = require('../models/Device');
const DeviceGroup = require('../models/DeviceGroup');
const DeviceRequest = require('../models/DeviceRequest');

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return String(forwarded).split(',')[0].trim();
  }
  return req.socket.remoteAddress;
}

function normalizeMac(mac) {
  return String(mac || '').trim().toUpperCase();
}

function normalizeFamilyId(familyId) {
  return String(familyId || '').trim();
}

function currentOtaVersion(req) {
  const version = req.query.CURRENT_OTA_VERSION ?? req.query.current_ota_version;
  return String(version || '').trim() || null;
}

async function registerManifestRequest(req, board) {
  const mac = normalizeMac(req.query.mac || req.headers['x-device-mac']);
  if (!mac || mac.length > 255 || (req.query.mac !== undefined && typeof req.query.mac !== 'string')) {
    return { ok: false, status: 400, error: 'MAC address is required.' };
  }

  const familyId = normalizeFamilyId(req.query.familyId);
  if (!familyId || familyId.length > 255 || typeof req.query.familyId !== 'string') {
    return { ok: false, status: 400, error: 'Family ID is required.' };
  }
  if (!board || board.length > 255) {
    return { ok: false, status: 400, error: 'Board is required.' };
  }


  const ip = clientIp(req);
  const devicePayload = {
    mac,
    family_id: familyId,
    board,
    last_ip: ip,
    last_seen_at: new Date()
  };

  const reportedVersion = currentOtaVersion(req);
  if (reportedVersion) {
    devicePayload.current_ota_version = reportedVersion;
    devicePayload.current_ota_version_reported_at = new Date();
  }

  // Use the same unique pair as the admin UI. A group can be created after
  // the first contact. Never infer a board from a family, version or MAC.
  async function register(trx) {
    const group = await DeviceGroup.query(trx).findOne({ family_id: familyId, board }).forShare();
    // MySQL may match different strings under a case/accent-insensitive collation.
    const compatible = group && group.family_id === familyId && group.board === board;
    const previous = await Device.query(trx).findOne({ mac }).forUpdate();
    const payload = { ...devicePayload, device_group_id: compatible ? group.id : null };
    if (previous) return Device.query(trx).patchAndFetchById(previous.id, payload);

    const created = await Device.query(trx).insert({
      ...payload, first_ip: ip, first_seen_at: new Date()
    });
    await DeviceRequest.query(trx).insert({
      device_id: created.id,
      mac,
      ip,
      method: req.method,
      path: req.path,
      query_json: JSON.stringify(req.query || {}),
      headers_json: JSON.stringify(redactHeaders(req.headers || {}))
    });
    return created;
  }

  try {
    return { ok: true, device: await Device.transaction(register) };
  } catch (err) {
    // Two requests may see the same new MAC concurrently on MySQL.
    if (err.name !== 'UniqueViolationError' && err.code !== 'ER_LOCK_DEADLOCK') throw err;
    return { ok: true, device: await Device.transaction(register) };
  }
}

function redactHeaders(headers) {
  const copy = { ...headers };
  delete copy.authorization;
  delete copy.cookie;
  return copy;
}

module.exports = {
  clientIp,
  normalizeMac,
  normalizeFamilyId,
  currentOtaVersion,
  registerManifestRequest
};
