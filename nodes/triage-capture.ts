import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Page } from 'playwright';
import { redactFull } from '../console/result.ts';
import { site } from '../console/site.ts';

const sensitive = /api[-_ /]?key|secret|password|token|pairing|ai-providers|auth[-/]|[?&#]key=/i;

/** Only the test instance may provide a final viewport. Sensitive screens use the execution record alone. */
export async function captureTriage(page: Page, dir: string, source: string, baseUrl: string) {
  const name = basename(source);
  const url = new URL(page.url());
  const safe = baseUrl === site.testUrl && url.origin === site.testUrl &&
    /^[a-z0-9][a-z0-9-]*\.yaml$/.test(name) && !sensitive.test(name) && !name.startsWith('31-') &&
    !/^\/(?:pair|sign-in|reset-password)/.test(url.pathname) && !sensitive.test(url.href) &&
    !(await page.locator('input[type=password]:visible, input[autocomplete=one-time-code]:visible, input[name*=token i]:visible, input[name*=secret i]:visible').count()) &&
    !(await page.getByRole('heading', { name: /^Key created:/ }).count()) &&
    !redactFull(await page.locator('body').ariaSnapshot({ timeout: 5000 })).includes('[redacted]');
  if (!safe) {
    await writeFile(join(dir, 'triage-text-only'), '', { flag: 'wx', mode: 0o600 });
    return;
  }
  const bytes = await page.screenshot({ type: 'jpeg', quality: 85, timeout: 10000,
    mask: [page.locator('input:visible, textarea:visible, [contenteditable=true]:visible')] });
  if (page.url() !== url.href) throw new Error('triage: screen changed during capture');
  await writeFile(join(dir, 'triage.jpeg'), bytes, { flag: 'wx', mode: 0o600 });
}
