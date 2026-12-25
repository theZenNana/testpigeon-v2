import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Page } from 'playwright';
import { units } from '../console/rattle-supervise.ts';
import { callOp } from '../console/rattle-transport.ts';
import { site } from '../console/site.ts';
import { operations } from '../rattle/rules/06-redact/redact_wire/ts/codec.ts';

/** Only the test instance may provide a final viewport. Sensitive screens use the execution record alone. */
export async function captureTriage(page: Page, dir: string, source: string, baseUrl: string) {
  const url = new URL(page.url());
  const isSafe = (secret_inputs: number, key_headings: number) => callOp(operations.is_safe, {
    base_url: units(baseUrl), test_url: units(site.testUrl), origin: units(url.origin), case_name: units(basename(source)),
    path: units(url.pathname), href: units(url.href), secret_inputs, key_headings, labels: [],
  });
  // The address first: the page is not read when that alone refuses it. The labels come last, asked on their own.
  const safe = isSafe(0, 0) && isSafe(
    await page.locator('input[type=password]:visible, input[autocomplete=one-time-code]:visible, input[name*=token i]:visible, input[name*=secret i]:visible').count(),
    await page.getByRole('heading', { name: /^Key created:/ }).count(),
  ) && !callOp(operations.shows_secret, units(await page.locator('body').ariaSnapshot({ timeout: 5000 })));
  if (!safe) {
    await writeFile(join(dir, 'triage-text-only'), '', { flag: 'wx', mode: 0o600 });
    return;
  }
  const bytes = await page.screenshot({ type: 'jpeg', quality: 85, timeout: 10000,
    mask: [page.locator('input:visible, textarea:visible, [contenteditable=true]:visible')] });
  if (page.url() !== url.href) throw new Error('triage: screen changed during capture');
  await writeFile(join(dir, 'triage.jpeg'), bytes, { flag: 'wx', mode: 0o600 });
}
