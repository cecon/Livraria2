const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');

// Only browser-local fixtures: no login, database or production writes.
const base = process.env.UI_TEST_URL || 'http://127.0.0.1:3046';
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(base).hostname));
const output = process.env.UI_TEST_OUTPUT || path.resolve('test-results/pesquisa');
const uid = '00000000-0000-4000-8000-000000000001';
const original = { sync_uid: uid, codigo: '9786562050067', titulo: 'Livro anterior',
  autor: 'Autor anterior', preco_centavos: 4400, categoria: 1, descricao: null, ativo: true };
const corrected = { ...original, codigo: '9786562050066', titulo: 'Livro corrigido', autor: 'Autor atualizado' };
fs.mkdirSync(output, { recursive: true });

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  const results = [];
  try {
    for (const width of [1440, 390]) for (const mode of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width, height: 960 } });
      await context.addCookies([{ name: 'nuvem_usuario', value: 'local-test-fixture', url: base }]);
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      await page.addInitScript(mode => localStorage.setItem('livraria-cloud-theme', mode), mode);
      let books = [original], stock = 2, fail = false, catalogRequests = 0;
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await context.route('**/api/**', async route => {
        const request = route.request(), pathname = new URL(request.url()).pathname;
        assert.equal(request.method(), 'GET', 'Search must never write data');
        if (pathname === '/api/catalogo') {
          catalogRequests++;
          return route.fulfill({ status: fail ? 503 : 200, json: fail
            ? { erro: 'Catálogo indisponível' } : { items: books, next: null } });
        }
        if (pathname === '/api/estoque/saldos') return route.fulfill({ json: [{ livro_uid: uid, saldo: stock }] });
        if (pathname === `/api/estoque/livros/${uid}/movimentos`) return route.fulfill({ json: [] });
        throw new Error(`Unexpected fixture request: ${pathname}`);
      });
      async function open() {
        await page.goto(base + '/pesquisa');
        await page.getByLabel('Código de Barras', { exact: true }).waitFor();
        await page.waitForFunction(() => !document.querySelector('#pesquisa-codigo').disabled);
      }
      // Correct the barcode after the page already loaded the old catalog.
      await open();
      const initialRequests = catalogRequests;
      books = [corrected]; stock = 5;
      await page.getByLabel('Código de Barras', { exact: true }).fill(corrected.codigo);
      await page.getByLabel('Código de Barras', { exact: true }).press('Enter');
      await page.getByRole('heading', { name: corrected.titulo, exact: true }).waitFor();
      assert.ok(catalogRequests > initialRequests, 'Barcode search must refresh the catalog');
      assert.match(await page.locator('dl').innerText(), /Estoque\s+5/);
      assert.match(await page.locator('dl').innerText(), /9786562050066/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.screenshot({ path: path.join(output, `codigo-${width}-${mode}.png`), fullPage: true });
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      assert.deepEqual(axe.violations.map(v => v.id), [], 'Search detail accessibility');
      // Text searches must also observe changes made while the window is open.
      books = [original]; await open(); books = [corrected];
      await page.getByLabel('Título ou Autor', { exact: true }).fill(corrected.autor);
      await page.getByLabel('Título ou Autor', { exact: true }).press('Enter');
      await page.getByRole('heading', { name: corrected.titulo, exact: true }).waitFor();
      // Failure is not a false empty result, and retry works without reloading.
      await open(); fail = true;
      await page.getByLabel('Código de Barras', { exact: true }).fill(corrected.codigo);
      await page.getByRole('button', { name: 'Pesquisar', exact: true }).first().click();
      await page.getByRole('alert').filter({ hasText: 'Não foi possível atualizar o catálogo' }).waitFor();
      assert.equal(await page.getByText('Nenhum livro encontrado', { exact: true }).count(), 0);
      fail = false;
      await page.getByRole('button', { name: 'Pesquisar', exact: true }).first().click();
      await page.getByRole('heading', { name: corrected.titulo, exact: true }).waitFor();
      // A genuinely missing barcode still reports the empty result.
      await open();
      await page.getByLabel('Código de Barras', { exact: true }).fill(original.codigo);
      await page.getByLabel('Código de Barras', { exact: true }).press('Enter');
      await page.getByText('Nenhum livro encontrado', { exact: true }).waitFor();
      // An initial loading failure must not leave the search permanently disabled.
      fail = true; await open();
      await page.getByRole('alert').filter({ hasText: 'Catálogo indisponível' }).waitFor();
      fail = false;
      await page.getByLabel('Código de Barras', { exact: true }).fill(corrected.codigo);
      await page.getByLabel('Código de Barras', { exact: true }).press('Enter');
      await page.getByRole('heading', { name: corrected.titulo, exact: true }).waitFor();
      assert.deepEqual(errors, []);
      results.push({ width, mode, barcode: 'passed', text: 'passed', retry: 'passed',
        initialFailureRetry: 'passed', notFound: 'passed', accessibilityViolations: axe.violations.length });
      console.log(`Pesquisa ${width} ${mode}: código atualizado, autor, estoque, falha/repetição e vazio OK`);
      await context.close();
    }
  } finally {
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
