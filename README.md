# olx-clima-bom

## Configuração do Supabase

Execute o arquivo `supabase_setup.sql` no SQL Editor do projeto Supabase para configurar os anúncios, fotos e perfis públicos. O script cria a tabela de perfis e os buckets de fotos usados pelos anúncios e avatares.

Implante a função de exclusão de conta com `supabase functions deploy delete-account`. Ela exige uma sessão autenticada e remove os anúncios, fotos, perfil, registros de moderação e a conta de autenticação do próprio usuário.

## Painel administrativo

O painel fica em `/admin.html` e não aparece na navegação pública. A página usa a autenticação Supabase, mas a autorização é conferida novamente no servidor; não coloque senha nem chave `service_role` no HTML.

Configure no projeto Supabase o segredo `ADMIN_EMAIL` com o e-mail confirmado da conta administradora e implante a função protegida:

```sh
supabase secrets set ADMIN_EMAIL=seu-email-admin@exemplo.com
supabase functions deploy admin-dashboard
```

O serviço `SUPABASE_SERVICE_ROLE_KEY` é fornecido pelo ambiente das Edge Functions do Supabase. O painel mostra contagens de usuários e anúncios, anúncios pendentes, cadastros recentes e permite suspender/reativar ou excluir contas. A exclusão pede confirmação e remove os anúncios, fotos, perfil e registros de moderação associados. A própria conta administradora não pode ser suspensa nem excluída pelo painel.