import {
  DOCUMENT_KINDS,
  createSchemaRegistry,
  loadV1,
  parseV1,
  validateDocument,
} from '../../packages/core/dist/index.js';

export const documentKinds = [...DOCUMENT_KINDS];

export function createRegistry() {
  return createSchemaRegistry(undefined, { includeProtocolSchemas: false });
}

export { parseV1, validateDocument, loadV1 };
