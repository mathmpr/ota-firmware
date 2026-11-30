exports.up = async function up(knex) {
  await knex.schema.alterTable('firmwares', (table) => {
    table.integer('target_device_id').unsigned().nullable()
      .references('id').inTable('devices').onDelete('CASCADE');
    table.index(['device_group_id', 'target_device_id', 'active']);
  });
};

exports.down = async function down(knex) {
  // A release restricted to one MAC must never become a group release.
  await knex('firmwares').whereNotNull('target_device_id').delete();
  await knex.schema.alterTable('firmwares', (table) => {
    table.dropIndex(['device_group_id', 'target_device_id', 'active']);
    table.dropForeign('target_device_id');
    table.dropColumn('target_device_id');
  });
};
