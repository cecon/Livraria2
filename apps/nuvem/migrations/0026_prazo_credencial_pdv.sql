-- Incidente de 27/12/2026. A ultima confirmacao do caixa foi em 21/12
-- as 22:14 em Sao Paulo. Aplicar o prazo por atividade somente a esse PDV.
-- Se o vinculo for ambiguo, estiver revogado ou ja renovado, nao alterar nada.
with candidato as (
  select d.uid, d.confirmado_em, d.versao_token
  from public.nuvem_pdv d
  join public.usuario u on u.sync_uid = d.usuario_uid
  where d.ativo and d.refresh_hash is not null
    and u.ativo and u.excluido_em is null and u.perfil in ('admin','operador')
    and d.confirmado_em >= timestamptz '2026-12-22 01:10:00+00'
    and d.confirmado_em <  timestamptz '2026-12-22 01:20:00+00'
    and d.confirmado_em > now() - interval '7 days'
    and d.refresh_expira_em > d.confirmado_em and d.refresh_expira_em <= now()
)
update public.nuvem_pdv d
set refresh_expira_em = c.confirmado_em + interval '90 days'
from candidato c
where (select count(*) from candidato) = 1
  and d.uid = c.uid and d.ativo and d.versao_token = c.versao_token
  and d.confirmado_em = c.confirmado_em and d.refresh_expira_em <= now();
