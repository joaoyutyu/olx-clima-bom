# olx-clima-bom

## Configuração do Supabase

Execute o arquivo `supabase_setup.sql` no SQL Editor do projeto Supabase para configurar os anúncios, fotos e perfis públicos. O script cria a tabela de perfis, os buckets de fotos usados pelos anúncios e avatares, e a função restrita `admin_runtime_stats` usada para consultar o tamanho do banco e do Storage.

Implante a função de exclusão de conta com `supabase functions deploy delete-account`. Ela exige uma sessão autenticada e remove anúncios, fotos, perfil, registros de moderação, todos os objetos do Storage pertencentes à conta e a conta de autenticação (incluindo o e-mail ativo).

## Painel administrativo

O painel fica em `/admin.html` e não aparece na navegação pública. A página usa a autenticação Supabase, mas a autorização é conferida novamente no servidor; não coloque senha nem chave `service_role` no HTML.

Configure no projeto Supabase o segredo `ADMIN_EMAIL` com o e-mail confirmado da conta administradora e implante a função protegida:

```sh
supabase secrets set ADMIN_EMAIL=seu-email-admin@exemplo.com
supabase functions deploy admin-dashboard
```

O serviço `SUPABASE_SERVICE_ROLE_KEY` é fornecido pelo ambiente das Edge Functions do Supabase. O painel mostra contagens de usuários e anúncios, anúncios pendentes, permite abrir um usuário para ver os anúncios agrupados por categoria, destacar individualmente anúncios aprovados, suspender/reativar ou excluir contas, enviar um link de redefinição de senha e consultar métricas do servidor. Em celulares e tablets, a navegação por ícones troca entre telas separadas de resumo, recursos e usuários; a busca abre Usuários e foca o campo de pesquisa. O botão Voltar retorna à seção anterior e recolhe os anúncios do usuário aberto antes de sair da lista. Os anúncios usam cards compactos com imagem, categoria, preço, status e destaque. As ações de conta disponíveis são suspender/reativar e excluir. O botão de tema claro/escuro salva a preferência, e as barras de rolagem ficam ocultas sem desativar a rolagem. A exclusão remove anúncios, fotos, perfil, registros de moderação, arquivos de Storage pertencentes ao usuário e a conta de autenticação com o e-mail ativo. A própria conta administradora não pode ser suspensa nem excluída pelo painel.

As páginas registram sessões conectadas pelo Supabase Realtime Presence sem enviar dados pessoais. A contagem representa conexões de navegador, não pessoas únicas. CPU, memória, disco do servidor e conexões são exibidos como percentuais quando as métricas do projeto estão disponíveis; banco e arquivos do Storage aparecem como tamanhos, pois a API não fornece a quota aplicável para calcular esses percentuais.

Na área de conta do anunciante autenticado, a opção “Monetização” abre uma tela em tela cheia com os planos Loja Grátis e Loja Parceira; a escolha preenche uma mensagem para o WhatsApp (82) 99386-9836. As telas internas de conta, anúncios, favoritos e perfis ocupam a tela inteira em qualquer dispositivo. O X e o botão Voltar retornam à tela anterior pelo histórico do navegador; ao editar um anúncio, voltar retorna a “Meus anúncios”, e ao abrir um anúncio pelos favoritos, retorna à lista de favoritos. A alteração de foto do perfil fica recolhida em uma opção compacta. A aba “Meus anúncios” agrupa as publicações por categoria e reorganiza os cards para celulares e tablets.

Anúncios da categoria “Serviços Locais” sempre exibem “A combinar”; o formulário não solicita preço e salva o valor como zero.