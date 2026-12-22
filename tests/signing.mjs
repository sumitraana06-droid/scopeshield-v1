// Shared by the tests: gives a document a known signing code, the way the
// emailed one would be set, and returns it for the approve request.
import { issueCode } from '../netlify/lib/signing-code.js';

export const codeFor = (id, email = 'jane@client.test') => issueCode(id, { email, source: 'document' }, '123456');
