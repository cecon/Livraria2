const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

module.exports = async function salesChange(t, db, base, token, adminToken, sale) {
  const cashUid = randomUUID();
  let number = 9000;
  await db.$executeRaw`insert into public.forma_pagamento(sync_uid,chave,rotulo)
    values(${cashUid}::uuid,'dinheiro','Especie')`;
  const post = async body => {
    const response = await fetch(base + "/sync/vendas", { method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const fresh = payments => ({ ...sale, pedidoUid: randomUUID(), numero: number++,
    data: "2026-12-13", numeroNoTurno: number,
    itens: sale.itens.map(i => ({ ...i, uid: randomUUID() })), pagamentos: payments });
  await t.test("troco em dinheiro e misto preserva bruto, liquido e reenvio", async () => {
    for (const payments of [
      [{ uid: randomUUID(), formaUid: cashUid, valorCentavos: 10000 }],
      [{ uid: randomUUID(), formaUid: cashUid, valorCentavos: 5000 },
        { uid: randomUUID(), formaUid: sale.pagamentos[0].formaUid, valorCentavos: 3000 }],
    ]) {
      const body = fresh(payments);
      const response = await post(body);
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.deepEqual(await post(body), response);
      assert.equal(await db.pedido.count({ where: { sync_uid: body.pedidoUid } }), 1);
      for (const payment of payments) {
        assert.equal((await db.pagamento_pedido.findUnique({ where: { sync_uid: payment.uid } })).valor_centavos,
          BigInt(payment.valorCentavos));
      }
    }
    const response = await fetch(base + "/admin/relatorios/vendas?data=2026-12-13&periodo=dia",
      { headers: { authorization: "Bearer " + adminToken } });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.resumo.subtotalCentavos, 12400);
    for (const order of report.pedidos) {
      assert.equal(order.recebimentos.reduce((sum, p) => sum + p.valorCentavos, 0), order.totalCentavos);
    }
  });
  await t.test("nao aceita troco de PIX nem troco maior que dinheiro e nao persiste rejeicoes", async () => {
    for (const payments of [
      [{ uid: randomUUID(), formaUid: sale.pagamentos[0].formaUid, valorCentavos: 7000 }],
      [{ uid: randomUUID(), formaUid: cashUid, valorCentavos: 100 },
        { uid: randomUUID(), formaUid: sale.pagamentos[0].formaUid, valorCentavos: 7000 }],
      [{ uid: randomUUID(), formaUid: cashUid, valorCentavos: 6100 }],
    ]) {
      const body = fresh(payments);
      assert.equal((await post(body)).status, 400);
      assert.equal(await db.pedido.count({ where: { sync_uid: body.pedidoUid } }), 0);
    }
  });
};
