const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { PrismaClient } = require("@prisma/client");

test("autenticacao, identidade e protocolo de catalogo em PostgreSQL isolado", { timeout: 60000 }, async t => {
  // Explicit opt-in prevents running destructive fixtures against a real database.
  assert.equal(process.env.API_TEST_DATABASE, "isolated-local");
  assert.match(process.env.DATABASE_URL ?? "", /@127\.0\.0\.1:55439\/livraria_test/);
  const db = new PrismaClient();
  const adminUid = randomUUID();
  const operatorUid = randomUUID();
  const alternateOperatorUid = randomUUID();
  const legacyUid = randomUUID();
  const productUid = randomUUID();
  let child;
  const base = "http://127.0.0.1:3003/api/v1";
  const password = randomUUID();
  async function request(route, token, body, method) {
    const response = await fetch(base + route, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    await db.$executeRawUnsafe("drop schema public cascade");
    await db.$executeRawUnsafe("create schema public");
    await db.$executeRawUnsafe("create schema if not exists extensions");
    await db.$executeRawUnsafe("create extension if not exists pgcrypto with schema extensions");
    await db.$executeRawUnsafe(`create table public.usuario (
      sync_uid uuid primary key, usuario text unique, nome text, senha_hash text,
      perfil text, ativo boolean default true, origem text default 'nuvem',
      atualizado_em timestamptz, sincronizado_em timestamptz default now(),
      excluido_em timestamptz)`);
    await db.$executeRawUnsafe(`create table public.livro (
      sync_uid uuid primary key, codigo text unique not null, titulo text not null,
      autor text, preco_centavos bigint default 0, categoria integer default 0,
      descricao text, busca_norm text default '', ativo boolean default true,
      excluido_em timestamptz)`);
    await db.$executeRaw`insert into public.usuario(sync_uid,usuario,senha_hash,perfil)
      values(${adminUid}::uuid,'admin',extensions.crypt(${password},extensions.gen_salt('bf')),'admin'),
      (${operatorUid}::uuid,'operador',extensions.crypt(${password},extensions.gen_salt('bf')),'operador'),
      (${alternateOperatorUid}::uuid,'operador.2',extensions.crypt(${password},extensions.gen_salt('bf')),'operador'),
      (${legacyUid}::uuid,'legado',encode(extensions.digest(${password},'sha256'),'hex'),'admin')`;
    const sql = fs.readFileSync(path.resolve(__dirname, "../sql/001_protocolo_catalogo.sql"), "utf8");
    // psql supports the multi-statement migration; input contains no credentials.
    const { execFileSync } = require("node:child_process");
    execFileSync("docker", ["exec", "-i", "livraria-separacao-db", "psql",
      "-U", "postgres", "-d", "livraria_test", "-v", "ON_ERROR_STOP=1"], { input: sql, stdio: ["pipe", "pipe", "pipe"] });
    await db.$executeRawUnsafe(`create table public.turno_operacao (
      sync_uid uuid primary key, pdv_uid uuid, operador_uid uuid, status text,
      abertura text, encerramento text, caixa_inicial_centavos bigint default 0,
      esperado_centavos bigint, conferido_centavos bigint, diferenca_centavos bigint,
      excluido_em timestamptz)`);
    await db.$executeRawUnsafe(`create table public.pedido (
      sync_uid uuid primary key, turno_uid uuid, total_centavos bigint default 0,
      cancelado boolean default false, excluido_em timestamptz)`);
    await db.$executeRawUnsafe(`create table public.caixa_movimento (
      sync_uid uuid primary key, turno_uid uuid, tipo text, valor_centavos bigint)`);
    child = spawn(process.execPath, [path.resolve(__dirname, "../dist/main.js")], {
      env: { ...process.env, PORT: "3003", API_OPERATIONS_ENABLED: "true", API_JWT_SECRET: randomUUID() + randomUUID() },
      stdio: "ignore",
    });
    let ready = false;
    for (let attempt = 0; attempt < 300; attempt++) {
      if (child.exitCode !== null) throw new Error("API de teste nao iniciou");
      try { if ((await fetch(base + "/health")).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, "API de teste nao ficou saudavel em 30 segundos");
    const adminLogin = (await request("/auth/login", null, { usuario: "admin", senha: password })).body;
    assert.equal(adminLogin.expiresIn, 28800);
    const adminToken = adminLogin.accessToken;
    const operatorToken = (await request("/auth/login", null, { usuario: "operador", senha: password })).body.accessToken;
    assert.ok(adminToken);
    assert.ok(operatorToken);
    await t.test("referencias exigem dispositivo e paginam sem perder registros", async () => {
      assert.equal((await request("/sync/referencias/usuario")).status, 401);
      assert.equal((await request("/sync/referencias/usuario", adminToken)).status, 403);
      const configured = await request("/pdv/configurar", null, {
        nome: "Referencias " + randomUUID(), usuario: "admin", senha: password,
      });
      const token = configured.body.accessToken;
      assert.ok(token);
      // More than one page, including an inactive operator, exercises the boundary.
      await db.$executeRawUnsafe(`insert into public.usuario(sync_uid,usuario,senha_hash,perfil,ativo)
        select gen_random_uuid(), 'ref.' || n, 'offline-test-hash', 'operador', n <> 501
        from generate_series(1,501) n`);
      try {
        let after = "";
        const rows = [];
        do {
          const result = await request("/sync/referencias/usuario?after=" + after, token);
          assert.equal(result.status, 200);
          assert.ok(result.body.registros.length <= 500);
          rows.push(...result.body.registros);
          const next = result.body.proximo;
          if (next) assert.ok(next > after);
          after = next;
        } while (after);
        assert.equal(rows.length, 505);
        assert.equal(new Set(rows.map(row => row.sync_uid)).size, rows.length);
        assert.ok(rows.some(row => row.usuario === "admin" && row.senha_hash));
        assert.ok(rows.find(row => row.usuario === "ref.501").excluido_em);
        assert.equal(rows.find(row => row.usuario === "ref.1").excluido_em, null);
        assert.equal((await request("/sync/referencias/pedido", token)).status, 400);
        assert.equal((await request("/sync/referencias/usuario?after=invalid", token)).status, 400);
        const alias = await fetch("http://127.0.0.1:3003/api/pdv/referencias/usuario", {
          headers: { authorization: "Bearer " + token },
        });
        assert.equal(alias.status, 200);
        assert.equal(alias.headers.get("cache-control"), "no-store");
      } finally {
        await db.$executeRawUnsafe("delete from public.usuario where usuario like 'ref.%'");
      }
    });
    await t.test("credenciais e permissoes", async () => {
      assert.ok((await request("/auth/login", null, { usuario: "  AdMiN  ", senha: password })).body.accessToken);
      assert.equal((await request("/auth/login", null, { usuario: "admin", senha: "errada" })).status, 401);
      assert.equal((await request("/auth/me")).status, 401);
      assert.equal((await request("/auth/me", adminToken + "alterado")).status, 401);
      assert.equal((await request("/pdvs", operatorToken, { nome: "caixa", usuarioUid: operatorUid })).status, 403);
      const me = (await request("/auth/me", adminToken)).body;
      assert.equal(me.perfil, "admin");
      assert.equal(me.usuario, "admin");
      assert.equal(me.uid, adminUid);
      assert.ok((await request("/auth/login", null, { usuario: "LEGADO", senha: password })).body.accessToken);
      const upgraded = await db.$queryRaw`select left(senha_hash,2) as prefixo from public.usuario
        where sync_uid=${legacyUid}::uuid`;
      assert.equal(upgraded[0].prefixo, "$2");
    });
    await t.test("cadastro publico do pdv configura e renova credencial", async () => {
      const nome = "PDV TESTE PUBLICO " + randomUUID();
      const configured = await request("/pdv/configurar", null, { nome, usuario: "admin", senha: password });
      assert.equal(configured.status, 201);
      assert.match(configured.body.uid, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.equal(configured.body.expiresIn, 900);
      assert.ok(configured.body.accessToken);
      assert.ok(configured.body.refreshToken);
      const saved = await db.$queryRaw`select uid::text as uid, nome, usuario_uid::text as usuario_uid
        from public.nuvem_pdv where uid=${configured.body.uid}::uuid`;
      assert.equal(saved[0].nome, nome);
      assert.equal(saved[0].usuario_uid, adminUid);
      const renewed = await request("/pdv/renovar", null,
        { pdvUid: configured.body.uid, refreshToken: configured.body.refreshToken });
      assert.equal(renewed.status, 201);
      assert.ok(renewed.body.accessToken);
      const rotated = await request("/pdv/configurar", null, { nome: "  " + nome.toLowerCase() + "  ", usuario: "ADMIN", senha: password });
      assert.equal(rotated.status, 201);
      assert.equal(rotated.body.uid, configured.body.uid);
      assert.notEqual(rotated.body.refreshToken, configured.body.refreshToken);
      assert.equal((await request("/pdv/renovar", null,
        { pdvUid: configured.body.uid, refreshToken: configured.body.refreshToken })).status, 401);
      const legacyRenewed = await fetch("http://127.0.0.1:3003/api/pdv/renovar", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pdvUid: configured.body.uid, refreshToken: rotated.body.refreshToken }),
      });
      assert.equal(legacyRenewed.status, 201);
      const legacyToken = (await legacyRenewed.json()).accessToken;
      const legacyCatalog = await fetch("http://127.0.0.1:3003/api/pdv/catalogo?limite=1", {
        headers: { authorization: "Bearer " + legacyToken },
      });
      assert.equal(legacyCatalog.status, 200);
      const prefixedCatalog = await fetch("http://127.0.0.1:3003/api/v1/pdv/catalogo?limite=1", {
        headers: { authorization: "Bearer " + legacyToken },
      });
      assert.equal(prefixedCatalog.status, 200);
      assert.equal((await request("/pdv/configurar", null,
        { nome: "PDV OPERADOR " + randomUUID(), usuario: "operador", senha: password })).status, 401);
    });
    await t.test("usuario autenticado troca a propria senha", async () => {
      const novaSenha = randomUUID();
      const response = await fetch(base + "/auth/senha", {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: "Bearer " + adminToken },
        body: JSON.stringify({ senha: novaSenha }),
      });
      assert.equal(response.status, 200);
      assert.equal((await request("/auth/login", null, { usuario: "admin", senha: password })).status, 401);
      assert.ok((await request("/auth/login", null, { usuario: "ADMIN", senha: novaSenha })).body.accessToken);
      const denied = await fetch(base + "/auth/senha", {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: "Bearer " + operatorToken },
        body: JSON.stringify({ senha: "curta" }),
      });
      assert.equal(denied.status, 400);
    });
    const enrolled = await request("/pdvs", adminToken, { nome: "caixa teste", usuarioUid: operatorUid });
    assert.equal(enrolled.status, 201);
    const deviceUid = enrolled.body.uid;
    let refreshToken = enrolled.body.refreshToken;
    let token = enrolled.body.accessToken;
    const devices = await request("/pdvs", adminToken);
    assert.equal(devices.status, 200);
    const listedDevice = devices.body.find(device => device.uid === deviceUid);
    assert.ok(listedDevice);
    assert.equal(listedDevice.cursorAplicado, "0");
    assert.equal(listedDevice.usuarioUid, operatorUid);
    assert.equal(listedDevice.usuario, "operador");
    const renamed = await request("/pdvs/" + deviceUid, adminToken,
      { nome: "maquina teste", usuarioUid: operatorUid }, "PUT");
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.refreshToken, undefined);
    assert.equal((await request("/auth/me", token)).status, 200);
    const reassigned = await request("/pdvs/" + deviceUid, adminToken,
      { nome: "maquina teste", usuarioUid: alternateOperatorUid }, "PUT");
    assert.equal(reassigned.status, 200);
    assert.ok(reassigned.body.refreshToken);
    assert.equal((await request("/auth/me", token)).status, 401);
    assert.equal((await request("/auth/pdv/renovar", null,
      { pdvUid: deviceUid, refreshToken })).status, 401);
    token = reassigned.body.accessToken;
    refreshToken = reassigned.body.refreshToken;
    const restored = await request("/pdvs/" + deviceUid, adminToken,
      { nome: "maquina teste", usuarioUid: operatorUid }, "PUT");
    assert.equal(restored.status, 200);
    assert.equal((await request("/auth/me", token)).status, 401);
    token = restored.body.accessToken;
    refreshToken = restored.body.refreshToken;
    await t.test("produto conserva UUID na troca 503 para ISBN", async () => {
      await db.$executeRaw`insert into public.livro(sync_uid,codigo,titulo,preco_centavos)
        values(${productUid}::uuid,'503','Livro teste',6000)`;
      await db.$executeRaw`update public.livro set codigo='9786585995887' where sync_uid=${productUid}::uuid`;
      await assert.rejects(db.$executeRaw`insert into public.livro(sync_uid,codigo,titulo)
        values(${randomUUID()}::uuid,'9786585995887','Duplicado')`);
      await assert.rejects(db.$executeRaw`update public.livro set sync_uid=${randomUUID()}::uuid
        where sync_uid=${productUid}::uuid`);
      await assert.rejects(db.$executeRaw`update public.livro set preco_centavos=9007199254740992
        where sync_uid=${productUid}::uuid`);
      const response = await request("/sync/catalogo?limite=1", token);
      assert.equal(response.status, 200);
      const first = response.body;
      assert.equal(first.alteracoes[0].produto.codigo, "503");
      assert.equal(first.alteracoes[0].produtoUid, productUid);
      assert.equal(first.temMais, true);
      assert.deepEqual((await request("/sync/catalogo?limite=1", token)).body, first);
      assert.equal((await request("/sync/catalogo/confirmacao", token, { cursorAplicado: first.proximoCursor })).status, 201);
      assert.equal((await request("/sync/catalogo/confirmacao", token, { cursorAplicado: first.proximoCursor })).status, 201);
      assert.equal((await request("/sync/catalogo/confirmacao", token, { cursorAplicado: first.proximoCursor })).status, 201);
      const second = (await request("/sync/catalogo", token)).body;
      assert.equal(second.alteracoes[0].produto.codigo, "9786585995887");
      assert.equal(second.alteracoes[0].produto.precoCentavos, 6000);
      assert.equal(second.alteracoes[0].produtoUid, productUid);
      await request("/sync/catalogo/confirmacao", token, { cursorAplicado: second.proximoCursor });
    });
    await t.test("exclusao explicita, rollback e migração reaplicavel", async () => {
      const before = await db.$queryRaw`select sequencia from public.nuvem_sync_contador`;
      await assert.rejects(db.$transaction(async tx => {
        await tx.$executeRaw`update public.livro set preco_centavos=6100 where sync_uid=${productUid}::uuid`;
        throw new Error("rollback");
      }));
      assert.deepEqual(await db.$queryRaw`select sequencia from public.nuvem_sync_contador`, before);
      await db.$executeRaw`delete from public.livro where sync_uid=${productUid}::uuid`;
      const page = (await request("/sync/catalogo", token)).body;
      assert.equal(page.alteracoes[0].operacao, "delete");
      assert.equal(page.alteracoes[0].produtoUid, productUid);
      assert.equal(page.alteracoes[0].produto, undefined);
      const softUid = randomUUID();
      await db.$executeRaw`insert into public.livro(sync_uid,codigo,titulo)
        values(${softUid}::uuid,'SOFT','Exclusao logica')`;
      await db.$executeRaw`update public.livro set excluido_em=now() where sync_uid=${softUid}::uuid`;
      const softEvents = await db.$queryRaw`select operacao from public.nuvem_catalogo_evento
        where produto_uid=${softUid}::uuid order by sequencia`;
      assert.deepEqual(softEvents.map(e=>e.operacao), ["upsert", "delete"]);
      const count = await db.$queryRaw`select count(*) from public.nuvem_catalogo_evento`;
      execFileSync("docker", ["exec", "-i", "livraria-separacao-db", "psql",
        "-U", "postgres", "-d", "livraria_test", "-v", "ON_ERROR_STOP=1"], { input: sql, stdio: ["pipe", "pipe", "pipe"] });
      assert.deepEqual(await db.$queryRaw`select count(*) from public.nuvem_catalogo_evento`, count);
    });
    await t.test("publicadores concorrentes nao ultrapassam commit pendente", async () => {
      let release;
      let acquired;
      const held = new Promise(resolve => { acquired = resolve; });
      const unblock = new Promise(resolve => { release = resolve; });
      const first = db.$transaction(async tx => {
        await tx.$executeRaw`insert into public.livro(sync_uid,codigo,titulo) values(${randomUUID()}::uuid,'A','A')`;
        acquired();
        await unblock;
      }, { timeout: 10000 });
      await held;
      let finished = false;
      const second = db.$executeRaw`insert into public.livro(sync_uid,codigo,titulo)
        values(${randomUUID()}::uuid,'B','B')`.then(() => { finished = true; });
      try {
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(finished, false);
      } finally { release(); }
      await Promise.all([first, second]);
      const events = await db.$queryRaw`select produto->>'codigo' as codigo
        from public.nuvem_catalogo_evento where produto->>'codigo' in ('A','B') order by sequencia`;
      assert.deepEqual(events.map(e => e.codigo), ["A", "B"]);
    });
    await t.test("prazo do PDV acompanha o uso autenticado e preserva a revogacao", async () => {
      const body = { pdvUid: deviceUid, refreshToken };
      const expiry = async () => (await db.$queryRaw`
        select refresh_expira_em as prazo from public.nuvem_pdv where uid=${deviceUid}::uuid`)[0].prazo.getTime();
      await db.$executeRaw`update public.nuvem_pdv set refresh_expira_em=now()+interval '1 hour'
        where uid=${deviceUid}::uuid`;
      const before = await expiry();
      const bad = (refreshToken[0] === "a" ? "b" : "a") + refreshToken.slice(1);
      assert.equal((await request("/pdv/renovar", null, { ...body, refreshToken: bad })).status, 401);
      assert.equal(await expiry(), before);
      assert.equal((await request("/pdv/renovar", null, body)).status, 201);
      assert.ok(await expiry() > before + 89 * 86400000);
      await db.$executeRaw`update public.nuvem_pdv set refresh_expira_em=now()-interval '1 hour'
        where uid=${deviceUid}::uuid`;
      const expired = await expiry();
      assert.equal((await request("/pdv/renovar", null, body)).status, 401);
      assert.equal(await expiry(), expired);
      await db.$executeRaw`update public.nuvem_pdv set refresh_expira_em=now()+interval '90 days'
        where uid=${deviceUid}::uuid`;
    });
    await t.test("recuperacao pontual so alcança um caixa ativo e inequivoco", async () => {
      const repair = fs.readFileSync(path.resolve(__dirname, "../../migrations/0026_prazo_credencial_pdv.sql"), "utf8")
        .replaceAll("now()", "timestamptz '2026-12-27 13:00:00+00'");
      const ids = [randomUUID(), randomUUID()];
      for (const id of ids) {
        await db.$executeRaw`insert into public.nuvem_pdv
          (uid,nome,usuario_uid,refresh_hash,confirmado_em,refresh_expira_em)
          values (${id}::uuid,'Teste de recuperacao',${operatorUid}::uuid,'fixture',
            '2026-12-22 01:14:00+00','2026-12-25 12:00:00+00')`;
      }
      try {
        assert.equal(await db.$executeRawUnsafe(repair), 0);
        await db.$executeRaw`update public.nuvem_pdv set ativo=false where uid=${ids[1]}::uuid`;
        assert.equal(await db.$executeRawUnsafe(repair), 1);
        assert.equal(await db.$executeRawUnsafe(repair), 0);
        const fixed = await db.$queryRaw`select uid::text as uid from public.nuvem_pdv
          where refresh_hash='fixture' and refresh_expira_em=confirmado_em+interval '90 days'`;
        assert.deepEqual(fixed, [{ uid: ids[0] }]);
      } finally {
        for (const id of ids) await db.$executeRaw`delete from public.nuvem_pdv where uid=${id}::uuid`;
      }
    });
    await t.test("token de dispositivo vinculado e revogavel", async () => {
      assert.equal((await request("/auth/pdv/renovar", null, { pdvUid: deviceUid, refreshToken: "errado" })).status, 401);
      const renewed = await request("/auth/pdv/renovar", null, { pdvUid: deviceUid, refreshToken });
      assert.equal(renewed.status, 201);
      assert.ok(renewed.body.accessToken);
      assert.equal((await request("/sync/catalogo", adminToken)).status, 403);
      const rotated = await request("/pdvs/" + deviceUid + "/token", adminToken, {});
      assert.equal(rotated.status, 201);
      assert.equal((await request("/sync/catalogo", token)).status, 401);
      assert.equal((await request("/auth/pdv/renovar", null, { pdvUid: deviceUid, refreshToken })).status, 401);
      token = rotated.body.accessToken;
      assert.equal((await request("/auth/me", token)).body.pdvUid, deviceUid);
      await db.$executeRaw`update public.usuario set ativo=false where sync_uid=${operatorUid}::uuid`;
      assert.equal((await request("/auth/me", token)).status, 401);
      assert.equal((await request("/auth/me", operatorToken)).status, 401);
    });
    await t.test("limitacao de tentativas de login", async () => {
      let response;
      for (let n = 0; n < 11; n++) {
        response = await request("/auth/login", null, { usuario: "admin", senha: "errada" });
      }
      assert.equal(response.status, 429);
    });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await stopped;
    }
    await db.$disconnect();
  }
});



