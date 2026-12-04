import type { DatabaseMigration } from './types';

export const productColorsMigration: DatabaseMigration = {
  id: '003-product-colors',
  description: 'Cores associadas aos produtos por empresa',
  async up(connection) {
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS aux_produtos_cores (
        id_empresa INT NOT NULL,
        id_produto INT NOT NULL,
        cor VARCHAR(100) NOT NULL,
        PRIMARY KEY (id_empresa, id_produto, cor),
        KEY idx_aux_produtos_cores_search (id_empresa, cor, id_produto)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  },
  async down(connection) {
    await connection.execute('DROP TABLE IF EXISTS aux_produtos_cores');
  },
};
