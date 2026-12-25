import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { CatalogEntry } from './catalog.ts';
import type { ChildOutcome, runChild } from './runner.ts';
import type { Run } from './store.ts';
import { localMedia } from './local-media.ts';

export const LOCAL = 'portal-local';
const titles = {
  shared: 'Invitatul intră în chat în browserul celui care l-a invitat',
  auto: 'Contul greșit este refuzat, apoi invitatul intră la autentificare',
  multiple: 'Două firme, alegerea contului și redeschiderea firmei',
  cold: 'Cititor în profil nou, pornire lentă și o singură reîncercare',
  refused: 'Acces refuzat, schimbarea limbii și întoarcerea în portal',
  client: 'Portalul clienților, validarea adresei și accesul oprit',
  admin: 'Administratorul vede firma, comenzile și jurnalul de audit',
  reader: 'Cititorul vede firma și jurnalul, fără comenzi de modificare',
};
const staff = (name: string) => name === 'admin' || name === 'reader';
const standalone = (name: string) => staff(name) || name === 'client';
const casePath = (name: string) => 'cases/local/' + (standalone(name) || name === 'refused' ? '' : 'invitation-') + name + '.ts';
const modes = new Map(Object.keys(titles).map(name => [casePath(name), name]));
export const isInvitation = (path: string) => modes.has(path);
const config = join(homedir(), '.config/testpigeon2/invitations.json');
const folder = 'apps/e2e/tests/invitation';
type Roots = { app: string; infra: string };

function roots(): Roots {
  const { app, infra } = JSON.parse(readFileSync(config, 'utf8'));
  if (!isAbsolute(app) || !isAbsolute(infra)) throw new Error();
  return { app, infra };
}

// These are virtual identifiers for one fixed test harness. No command, directory or host comes from the form.
function revision({ app, infra }: Roots, mode: string) {
  const hash = createHash('sha256');
  const harness = standalone(mode) ? ['frontends.ts', staff(mode) ? 'admin.ts' : 'client.ts'] : ['run.ts', 'room.ts', 'loopback.ts', 'workos.ts'];
  const workers = staff(mode) ? ['admin/src/worker.mjs', 'admin/src/staff.mjs', 'admin/src/adminCubes.mjs']
    : mode === 'client' ? ['client-gate/worker.mjs'] : ['portal/src/worker.mjs', 'edge-gate/worker.mjs'];
  for (const file of ['media.ts', ...harness]) hash.update(readFileSync(join(app, folder, file)));
  for (const file of [...workers, 'shared/i18n.mjs', 'shared/control.mjs', 'laws/lib/d1Sqlite.mjs'])
    hash.update(readFileSync(join(infra, file)));
  if (!standalone(mode)) hash.update(readFileSync(join(app, 'apps/web/dist/index.html')));
  return hash.digest('hex');
}

export function invitations(source?: Roots): CatalogEntry[] {
  if (!source && ((process.env.NODE_TEST_CONTEXT && process.env.MSQA_INVITATION_E2E !== '1') || process.env.MSQA_OFFLINE === '1' || !existsSync(config))) return [];
  return Object.entries(titles).map(([name, title]) => {
    const path = casePath(name);
    let hash = '';
    try { hash = revision(source ?? roots(), name); } catch { /* show unavailable cases without exposing host paths */ }
    const group = staff(name) ? 'Roluri' : name === 'client' ? 'Clienți' : name === 'refused' ? 'Acces' : 'Invitații';
    const tags = [staff(name) ? 'zona:Admin local' : 'zona:Portal local', 'grup:' + group];
    return { path, title, tags, hash: hash && createHash('sha256').update(hash + path).digest('hex'),
      ...(!hash && { error: 'Verifică sursele locale și buildul web.' }) };
  });
}

const labels = ['O invitație și o singură trimitere din portal', 'Sesiunea inițială și identitatea contului',
  'Invitatul potrivit, rolul și chatul conectat', 'Firma vizibilă și redeschisă fără drepturi de administrare'];
const exit = (mode?: string) => 'Ieșire din ' + (mode === 'cold' ? 'cub' : 'portal') + ' verificată în ambele taburi';
function checkpoints(mode: string) {
  if (staff(mode)) return { steps: ['dashboard', 'tenant', 'role', 'done'], names: ['Lista firmelor', 'Datele firmei suspendate',
    mode === 'admin' ? 'Comenzi active pentru administrator' : 'Setări doar pentru citire', 'Suspendarea în jurnalul de audit'] };
  if (mode === 'client') return { steps: ['login', 'validation', 'done'], names: ['Formularul firmei', 'Adresă invalidă refuzată', 'Portal dezactivat'] };
  if (mode === 'refused') return { steps: ['denied', 'language', 'done'], names: ['Acces refuzat în engleză', 'Mesaj în română și alegerea altui cont', 'Înapoi la portal'] };
  return { steps: ['mail', 'identity', 'chat', 'portal', 'done'], names: [...labels, exit(mode)] };
}

export function result(run: Run, outcome: ChildOutcome): Run {
  const mode = modes.get(run.casePath);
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
  const mode = modes.get(run.casePath);
  const current = invitations(source).find(entry => entry.path === run.casePath);
  if (!mode || !current?.hash || run.hash !== current.hash || run.target !== LOCAL || run.engine !== 'playwright' ||
      run.model !== undefined || run.verifyDb !== true) throw new Error('Scenariu local invalid sau schimbat. Reîncarcă lista.');
  const tmp = mkdtempSync('/tmp/msqa-invite-');
  try {
    const outcome = await start([process.execPath, join(source.app, folder, standalone(mode) ? 'frontends.ts' : 'run.ts')], {
      cwd: source.app, signal, timeoutMs: 120000,
      env: { HOME: homedir(), PATH: process.env.PATH ?? '/usr/bin', TMPDIR: tmp, TARGET_INFRA_ROOT: source.infra,
        TARGET_INVITATION_CASE: mode, TARGET_INVITATION_MEDIA_DIR: tmp },
    });
    if (invitations(source).find(entry => entry.path === run.casePath)?.hash !== run.hash) throw new Error('Sursele locale s-au schimbat.');
    return localMedia(result(run, outcome), dir, tmp, checkpoints(mode).steps, outcome.clean);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
