import { expect, test } from '@playwright/test';

for (const admin of [false, true]) {
  const service = admin ? 'UOA Admin' : 'Example SSO';
  test(service + ' distinguishes throttling, recovery, verification and service outages', async ({ page }) => {
    await page.clock.install();
    await page.addInitScript(admin => {
      Object.assign(window, {
        __UOA_CONFIG_URL__: admin ? location.origin + '/internal/admin/config' : 'https://sso.example.test/config',
        __UOA_CLIENT_CONFIG__: {
          enabled_auth_methods: ['email_password'], language_config: 'en', allow_registration: false,
          ui_theme: {
            colors: { bg: '#f8fafc', surface: '#ffffff', text: '#0f172a', muted: '#475569', primary: '#2563eb',
              primary_text: '#ffffff', border: '#e2e8f0', danger: '#dc2626', danger_text: '#ffffff' },
            radii: { card: '16px', input: '8px', button: '8px' }, density: 'comfortable',
            typography: { font_family: 'sans', base_text_size: 'md' },
            button: { style: 'solid' }, card: { style: 'bordered' }, logo: { url: '', alt: 'Example' },
          },
        },
      });
    }, admin);
    let logins = 0;
    let resets = 0;
    let verifications = 0;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://127.0.0.1:5275') return route.abort();
      if (route.request().method() !== 'POST') return route.continue();
      const limited = { status: 429, headers: { 'Retry-After': '90' }, json: { error: 'Request failed' } };
      if (url.pathname === '/auth/login') {
        if (++logins === 1) return route.fulfill(limited);
        return route.fulfill({ json: { ok: true, twofa_required: true, twofa_token: 'fixture' } });
      }
      if (url.pathname === '/auth/reset-password/request') {
        if (++resets === 1) return route.fulfill(limited);
        return route.fulfill({ json: {} });
      }
      if (url.pathname === '/2fa/verify') {
        if (++verifications === 1) return route.fulfill(limited);
        return route.fulfill({ status: verifications === 2 ? 401 : 503, json: { error: 'Request failed' } });
      }
      return route.abort();
    });
    await page.goto('/');
    await expect(page.getByText(service, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check access status' })).toHaveCount(0);
    const address = 'operator@example.test';
    const email = page.getByLabel('Email', { exact: true }).first();
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
    const signIn = async () => {
      await page.locator('input[type=password]').fill('fixture');
      await click('Sign in');
    };
    const error = page.getByRole('alert');
    await email.fill(address);
    await signIn();
    await expect(error).toContainText('Try again at');
    await click('Forgot your password?');
    await expect(email).toHaveValue(address);
    await click('Send reset instructions');
    await expect(error).toContainText('Try again at');
    await expect(page.getByText('We sent instructions to your email')).toHaveCount(0);
    await click('Send reset instructions');
    await expect(page.getByRole('status')).toContainText('If ' + address + ' is registered with ' + service);
    await click('Change email address');
    await expect(email).toHaveValue(address);
    await click('Back to sign in');
    await expect(email).toHaveValue(address);
    await signIn();
    await expect(page.getByText(address, { exact: true })).toBeVisible();
    for (const message of ['Try again at', 'Could not verify', 'service is unavailable']) {
      await page.locator('input[autocomplete=one-time-code]').fill('123456');
      await click('Verify');
      await expect(error).toContainText(message);
    }
    await page.clock.fastForward(301_000);
    await expect(error).toContainText('expired');
    await expect(page.getByRole('button', { name: 'Verify', exact: true })).toBeDisabled();
    await click('Back to sign in');
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(email).toHaveValue(address);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
