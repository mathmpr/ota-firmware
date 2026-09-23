const bcrypt = require('bcrypt');

exports.seed = async function seed(knex) {
  const email = process.env.DEFAULT_ADMIN_EMAIL || 'admin@ota.local';
  const password = process.env.DEFAULT_ADMIN_PASSWORD || 'admin123456';
  const existing = await knex('users').where({ email }).first();
  if (existing) {
    return;
  }

  const passwordHash = await bcrypt.hash(password, 10);

  await knex('users').insert({
    email,
    name: 'Administrator',
    password_hash: passwordHash
  });
};
