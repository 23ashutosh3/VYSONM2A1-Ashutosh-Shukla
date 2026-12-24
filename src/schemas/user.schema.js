import { DataTypes } from 'sequelize';
import { sequelize } from '../sequelize.js';

// M2A2 Q5: users who own short codes, identified by their api_key.
export const User = sequelize.define(
  'User',
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    email: {
      type: DataTypes.TEXT,
      allowNull: false,
      unique: true,
    },
    name: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    api_key: {
      type: DataTypes.TEXT,
      allowNull: false,
      unique: true,
    },
    // M2A2 Q12: "hobby" by default; "enterprise" is set manually in the
    // users table for now and allows bulk creation.
    // M2A5 Q10: "free" is limited to 5 requests per 60 seconds.
    tier: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'hobby',
      validate: { isIn: [['free', 'hobby', 'enterprise']] },
    },
    // literal() makes this a database default, so rows inserted with plain
    // SQL get a timestamp too, not only rows created through Sequelize.
    created_at: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: sequelize.literal('CURRENT_TIMESTAMP'),
    },
  },
  {
    tableName: 'users',
    timestamps: false,
  },
);
