import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { CatalogEntry } from './catalog.ts';
import type { ChildOutcome, runChild } from './runner.ts';
import type { Run } from './store.ts';
import { localMedia } from './local-media.ts';
import { askInvitations, type Invitation } from './rattle.ts';

export const LOCAL = 'portal-local';
// The scenarios in the order of the page; rattle/rules/03-catalog/tp2_paths/src/invitations.rt says what each path is.
const titles = {
  'cases/local/invitation-shared.ts': 'Invitatul intră în chat în browserul celui care l-a invitat',
  'cases/local/invitation-auto.ts': 'Contul greșit este refuzat, apoi invitatul intră la autentificare',
  'cases/local/invitation-multiple.ts': 'Două firme, alegerea contului și redeschiderea firmei',
  'cases/local/invitation-cold.ts': 'Cititor în profil nou, pornire lentă și o singură reîncercare',
  'cases/local/refused.ts': 'Acces refuzat, schimbarea limbii și întoarcerea în portal',
  'cases/local/client.ts': 'Portalul clienților, validarea adresei și accesul oprit',
  'cases/local/admin.ts': 'Administratorul vede firma, comenzile și jurnalul de audit',
  'cases/local/reader.ts': 'Cititorul vede firma și jurnalul, fără comenzi de modificare',
};
const invitationOf = (path: string) => askInvitations([path])[0];
export const isInvitation = (path: string) => invitationOf(path) !== undefined;
const config = join(homedir(), '.config/testpigeon2/invitations.json');
const folder = 'apps/e2e/tests/invitation';
type Roots = { app: string; infra: string };

function roots(): Roots {
  const { app, infra } = JSON.parse(readFileSync(config, 'utf8'));
  if (!isAbsolute(app) || !isAbsolute(infra)) throw new Error();
  return { app, infra };
}

// These are virtual identifiers for one fixed test harness. No command, directory or host comes from the form.
const HARNESS = { portal: ['run.ts', 'room.ts', 'loopback.ts', 'workos.ts'], staff: ['frontends.ts', 'admin.ts'], client: ['frontends.ts', 'client.ts'] };
const WORKERS = {
  portal: ['portal/src/worker.mjs', 'edge-gate/worker.mjs'], staff: ['admin/src/worker.mjs', 'admin/src/staff.mjs', 'admin/src/adminCubes.mjs'],
  client: ['client-gate/worker.mjs'],
};
const GROUPS = { invitations: 'Invitații', access: 'Acces', clients: 'Clienți', roles: 'Roluri' };
function revision({ app, infra }: Roots, { front, standalone }: Invitation) {
  const hash = createHash('sha256');
  for (const file of ['media.ts', ...HARNESS[front]]) hash.update(readFileSync(join(app, folder, file)));
  for (const file of [...WORKERS[front], 'shared/i18n.mjs', 'shared/control.mjs', 'laws/lib/d1Sqlite.mjs'])
    hash.update(readFileSync(join(infra, file)));
  if (!standalone) hash.update(readFileSync(join(app, 'apps/web/dist/index.html')));
  return hash.digest('hex');
}

export function invitations(source?: Roots): CatalogEntry[] {
  if (!source && ((process.env.NODE_TEST_CONTEXT && process.env.MSQA_INVITATION_E2E !== '1') || process.env.MSQA_OFFLINE === '1' || !existsSync(config))) return [];
  const known = askInvitations(Object.keys(titles));
  return Object.entries(titles).flatMap(([path, title], index) => {
    const it = known[index];
    if (!it) return [];
    let hash = '';
    try { hash = revision(source ?? roots(), it); } catch { /* show unavailable cases without exposing host paths */ }
    const tags = [it.front === 'staff' ? 'zona:Admin local' : 'zona:Portal local', 'grup:' + GROUPS[it.group]];
    return [{ path, title, tags, hash: hash && createHash('sha256').update(hash + path).digest('hex'),
      ...(!hash && { error: 'Verifică sursele locale și buildul web.' }) }];
  });
}

const labels = ['O invitație și o singură trimitere din portal', 'Sesiunea inițială și identitatea contului',
  'Invitatul potrivit, rolul și chatul conectat', 'Firma vizibilă și redeschisă fără drepturi de administrare'];
const exit = (mode?: string) => 'Ieșire din ' + (mode === 'cold' ? 'cub' : 'portal') + ' verificată în ambele taburi';
function checkpoints(mode: string) {
  if (mode === 'admin' || mode === 'reader') return { steps: ['dashboard', 'tenant', 'role', 'done'], names: ['Lista firmelor', 'Datele firmei suspendate',
    mode === 'admin' ? 'Comenzi active pentru administrator' : 'Setări doar pentru citire', 'Suspendarea în jurnalul de audit'] };
  if (mode === 'client') return { steps: ['login', 'validation', 'done'], names: ['Formularul firmei', 'Adresă invalidă refuzată', 'Portal dezactivat'] };
  if (mode === 'refused') return { steps: ['denied', 'language', 'done'], names: ['Acces refuzat în engleză', 'Mesaj în română și alegerea altui cont', 'Înapoi la portal'] };
  return { steps: ['mail', 'identity', 'chat', 'portal', 'done'], names: [...labels, exit(mode)] };
}

export function result(run: Run, outcome: ChildOutcome): Run {
  const mode = invitationOf(run.casePath)?.mode;
  const proof = outcome.stderr.split(/\r?\n/).filter(line => line.startsWith('invitation:'));
  if (!mode) throw new Error('Scenariu local necunoscut.');
  const { names, steps } = checkpoints(mode);
  const missed = steps.findIndex((key, index) => proof[index] !== 'invitation:' + mode + ':' + key);
  const passed = missed === -1 && proof.length === steps.length && outcome.code === 0 && !outcome.stopped && outcome.clean;
  const endedAt = new Date().toISOString();
  return { ...run, endedAt, durationMs: Date.parse(endedAt) - Date.parse(run.startedAt ?? run.queuedAt),
    status: passed ? 'passed' : outcome.stopped === 'aborted' ? 'interrupted' : outcome.code === 1 ? 'failed' : 'error',
    steps: names.slice(0, missed < 0 ? names.length : missed + 1).map((name, i) => ({ name, status: i === missed ? 'failed' : 'passed' })),
    ...(!passed && { error: outcome.stopped || (!outcome.clean ? 'Proces local rămas activ' : 'Probă neconfirmată: ' + (names[missed] ?? 'închiderea testului')) }),
    ...(!outcome.clean && { blocked: true }) };
}

export async function executeInvitation(run: Run, signal: AbortSignal, start: typeof runChild, dir: string, source = roots()): Promise<Run> {
  const scenario = invitationOf(run.casePath);
  const current = invitations(source).find(entry => entry.path === run.casePath);
  if (!scenario || !current?.hash || run.hash !== current.hash || run.target !== LOCAL || run.engine !== 'playwright' ||
      run.model !== undefined || run.verifyDb !== true) throw new Error('Scenariu local invalid sau schimbat. Reîncarcă lista.');
  const tmp = mkdtempSync('/tmp/msqa-invite-');
  try {
    const outcome = await start([process.execPath, join(source.app, folder, scenario.standalone ? 'frontends.ts' : 'run.ts')], {
      cwd: source.app, signal, timeoutMs: 120000,
      env: { HOME: homedir(), PATH: process.env.PATH ?? '/usr/bin', TMPDIR: tmp, TARGET_INFRA_ROOT: source.infra,
        TARGET_INVITATION_CASE: scenario.mode, TARGET_INVITATION_MEDIA_DIR: tmp },
    });
    if (invitations(source).find(entry => entry.path === run.casePath)?.hash !== run.hash) throw new Error('Sursele locale s-au schimbat.');
    return localMedia(result(run, outcome), dir, tmp, checkpoints(scenario.mode).steps, outcome.clean);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
