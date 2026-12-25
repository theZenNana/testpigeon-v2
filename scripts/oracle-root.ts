// Test-only preload used by rattle/tests/oracle-runner to point the console transport at an uninstalled candidate binary.
// Never imported by production code.
import { setTestRoot } from '../console/rattle-transport.ts';

if (process.env.UNICORN_ORACLE_ROOT) setTestRoot(process.env.UNICORN_ORACLE_ROOT);
