import 'fake-indexeddb/auto'

// Test-only backup signing key so signed export/restore paths run in tests.
// Never a real secret; production sets BACKUP_SIGNING_KEY in the server env.
process.env.BACKUP_SIGNING_KEY ||= 'kayan-test-backup-signing-key-0123456789abcdef'
