const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');

// Public family/board pairs are part of the protocol of devices in the field.
// A common product version does not change those identifiers.
const targets = [
  { chip: 'esp32', chipId: 0, board: 'esp32-devkit' },
  { chip: 'esp32c3', chipId: 5, board: 'esp32c3-super-mini' },
  { chip: 'esp32s3', chipId: 9, board: 'esp32s3' }
];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readEntryHubRelease(files) {
  const manifest = files.find(file => file.originalname === 'release.json');
  if (files.length !== 4 || !manifest || manifest.size > 8192) {
    throw new Error('Selecione release.json e os três arquivos .bin da mesma versão.');
  }
  let data;
  try {
    data = JSON.parse(await readFile(manifest.path, 'utf8'));
  } catch {
    throw new Error('Não foi possível ler release.json.');
  }
  const { schema, product, version, images } = data || {};
  if (schema !== 1 || !['intelbras', 'hikvision'].includes(product) ||
      typeof version !== 'string' || version.length > 31 || !/^\d+\.\d+\.\d+$/.test(version) ||
      !Array.isArray(images) || images.length !== targets.length) {
    throw new Error('Formato, produto ou versão inválida em release.json.');
  }
  const artifacts = [];
  for (const { chip, chipId, board } of targets) {
    const familyId = product === 'intelbras' ? 'entry-hub-intelbras-gateway-ss3532mf' : 'entry-hub-hikvision-gateway-' + chip;
    const name = product + '-' + version + '-' + chip + '.bin';
    const image = images.find(item => item?.chip === chip);
    const file = files.find(item => item.originalname === name);
    if (!file || !image || image.file !== name || image.familyId !== familyId || image.board !== board ||
        image.size !== file.size || image.size < 256 || image.size > 0x180000) {
      throw new Error('Arquivo ausente ou incompatível para ' + board + '.');
    }
    const bytes = await readFile(file.path);
    const marker = 'EH-GATEWAY-1|' + familyId + '|' + board + '|' + version + '|';
    if (bytes.length !== image.size || bytes[0] !== 0xe9 || bytes.readUInt16LE(12) !== chipId ||
        bytes[23] !== 1 || !bytes.includes(Buffer.from(marker)) ||
        sha256(bytes.subarray(0, -32)) !== bytes.subarray(-32).toString('hex') || sha256(bytes) !== image.sha256) {
      throw new Error('Chip, versão ou integridade inválida para ' + board + '.');
    }
    artifacts.push({ family_id: familyId, board, file });
  }
  return { product, version, artifacts };
}

module.exports = { readEntryHubRelease };
