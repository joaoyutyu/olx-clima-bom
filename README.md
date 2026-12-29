# olx-clima-bom

## Configuração do Supabase

Execute o arquivo `supabase_setup.sql` no SQL Editor do projeto Supabase para configurar os anúncios, fotos e perfis públicos. O script cria a tabela de perfis e os buckets de fotos usados pelos anúncios e avatares.

Implante a função de exclusão de conta com `supabase functions deploy delete-account`. Ela exige uma sessão autenticada e remove os anúncios, fotos, perfil, registros de moderação e a conta de autenticação do próprio usuário.