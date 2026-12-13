use livraria_2_lib::{adapters::persistencia::{inicializar_schema, pagamento_pedido_sql, turno_repo::SeaTurnoRepo},
    application::{ports_turno::TurnoRepo, turno}};
use sea_orm::{ConnectionTrait, Database, Statement};

#[tokio::test]
async fn troco_desconta_so_dinheiro_no_relatorio_fechamento_e_limite_de_sangria() {
    let db = Database::connect("sqlite::memory:").await.unwrap();
    inicializar_schema(&db).await.unwrap();
    let repo = SeaTurnoRepo::new(db.clone());
    let aberto = turno::abrir(&repo, "op", 1000).await.unwrap();
    for sql in [
        "INSERT INTO forma_pagamento(id,chave,rotulo) VALUES(1,'dinheiro','Especie'),(2,'pix','PIX')",
        "INSERT INTO pedido(numero,cliente,turno,data,total_centavos,cancelado) VALUES
          (1,'CLIENTE','manha','2026-12-13',3500,0),
          (2,'CLIENTE','manha','2026-12-13',3000,0),
          (3,'CLIENTE','manha','2026-12-13',1000,1),
          (4,'CLIENTE','manha','2026-12-13',700,0)",
        "INSERT INTO pagamento_pedido(pedido_numero,forma_id,valor_centavos) VALUES
          (1,1,5000),(2,1,2000),(2,2,2000),(3,1,2000),(4,2,700)",
    ] {
        db.execute(Statement::from_string(db.get_database_backend(), sql)).await.unwrap();
    }
    db.execute(Statement::from_sql_and_values(db.get_database_backend(),
        "UPDATE pedido SET turno_uid=?", [aberto.sync_uid.clone().into()])).await.unwrap();
    let cash = pagamento_pedido_sql::por_pedido(&db, 1).await.unwrap();
    assert_eq!(cash[0].valor_centavos, 3500);
    let mixed = pagamento_pedido_sql::por_pedido(&db, 2).await.unwrap();
    assert_eq!(mixed.iter().map(|p| p.valor_centavos).sum::<i64>(), 3000);
    assert_eq!(mixed.iter().find(|p| p.chave == "dinheiro").unwrap().valor_centavos, 1000);
    let summary = turno::resumo(&repo, &aberto.sync_uid).await.unwrap();
    assert_eq!(summary.qtd_vendas, 3);
    assert_eq!(summary.esperado_dinheiro_centavos, 5500);
    assert_eq!(summary.por_forma.iter().map(|(_, v)| v).sum::<i64>(), 7200);
    assert!(repo.registrar_movimento(&aberto.sync_uid, "op", "sangria", 5501, "cofre").await.is_err());
    repo.registrar_movimento(&aberto.sync_uid, "op", "sangria", 500, "cofre").await.unwrap();
    let closed = turno::encerrar(&repo, &aberto.sync_uid, 5000).await.unwrap();
    assert_eq!(closed.diferenca_centavos, 0);
    let raw = db.query_one(Statement::from_string(db.get_database_backend(),
        "SELECT valor_centavos FROM pagamento_pedido WHERE pedido_numero=1")).await.unwrap().unwrap();
    assert_eq!(raw.try_get::<i64>("", "valor_centavos").unwrap(), 5000);
}
