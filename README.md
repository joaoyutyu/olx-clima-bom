# olx-clima-bom

## Aplicativo Android (APK)

O projeto Android fica em `android-app/` e contém dois apps independentes: Clima Bom abre `https://joaoyutyu.github.io/olx-clima-bom/`, enquanto Clima Bom Admin abre `https://joaoyutyu.github.io/olx-clima-bom/admin.html`. O app público e o administrativo têm IDs próprios, podem ser instalados juntos e precisam de internet. As barras superior e inferior do Android acompanham o tema claro/escuro da página. Links externos são abertos no navegador do aparelho; no app público, o seletor de fotos do Android é usado para enviar imagens.

Para gerar o APK público, use `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\build-apk.ps1` dentro de `android-app/`. Para gerar o APK administrativo, acrescente `-Module admin`. Os arquivos ficam em `android-app/app/build/outputs/apk/debug/app-debug.apk` e `android-app/admin/build/outputs/apk/debug/admin-debug.apk`. No Android Studio, execute `:app:assembleDebug` ou `:admin:assembleDebug`.

Os identificadores são `com.joaoyutyu.climabom` para o app público e `com.joaoyutyu.climabom.admin` para o administrativo; mantenha cada ID estável para permitir atualizações. Os APKs de depuração podem ser instalados diretamente, mas a distribuição final requer assinatura própria.

## Configuração do Supabase

Execute o arquivo `supabase_setup.sql` no SQL Editor do projeto Supabase para configurar os anúncios, fotos, perfis públicos e planos de conta. Ele cria as contas existentes e novas no Plano Loja Grátis, com limite de 3 anúncios; contas confirmadas manualmente no Plano Loja Parceira podem cadastrar até 50. O limite é conferido na função de publicação e no banco, inclusive para anúncios pendentes.

Implante a função de exclusão de conta com `supabase functions deploy delete-account`. Ela exige uma sessão autenticada e remove anúncios, fotos, perfil, registros de moderação, todos os objetos do Storage pertencentes à conta e a conta de autenticação (incluindo o e-mail ativo).

Implante também as funções atualizadas com `supabase functions deploy moderate-and-publish-ad` e `supabase functions deploy admin-dashboard`. Depois de confirmar a contratação pelo WhatsApp, a equipe ativa ou desativa o Plano Loja Parceira na lista de usuários do painel administrativo. Ao desativar, a conta volta ao Plano Loja Grátis, mantém os 3 anúncios mais recentes e exclui permanentemente os anúncios excedentes e suas fotos; destaques e turbinadas ativas também são encerrados. A pessoa deve recarregar o site para ver o plano atualizado.

Contas Loja Parceira têm limite de 50 anúncios e podem turbinar até 2 anúncios por mês, com duração escolhida de 1, 2 ou 3 dias. A contagem mensal e a expiração são validadas no banco Supabase; somente anúncios aprovados podem ser turbinados. Execute primeiro o `supabase_setup.sql` atualizado para criar as tabelas, políticas e funções necessárias.

## Painel administrativo

O painel fica em `/admin.html` e não aparece na navegação pública. A página usa a autenticação Supabase, mas a autorização é conferida novamente no servidor; não coloque senha nem chave `service_role` no HTML.

Configure no projeto Supabase o segredo `ADMIN_EMAIL` com o e-mail confirmado da conta administradora e implante a função protegida:

```sh
supabase secrets set ADMIN_EMAIL=seu-email-admin@exemplo.com
supabase functions deploy admin-dashboard
```

O serviço `SUPABASE_SERVICE_ROLE_KEY` é fornecido pelo ambiente das Edge Functions do Supabase. O painel mostra contagens de usuários e anúncios, anúncios pendentes, permite abrir um usuário para ver os anúncios agrupados por categoria, destacar individualmente anúncios aprovados, suspender/reativar ou excluir contas, enviar um link de redefinição de senha e consultar métricas do servidor. Em celulares e tablets, a navegação por ícones troca entre telas separadas de resumo, recursos e usuários; a busca abre Usuários e foca o campo de pesquisa. O botão Voltar retorna à seção anterior e recolhe os anúncios do usuário aberto antes de sair da lista. Os anúncios usam cards compactos com imagem, categoria, preço, status e destaque. As ações de conta disponíveis são suspender/reativar e excluir. Ao excluir um anúncio, o painel também remove as denúncias vinculadas a ele. O botão de tema claro/escuro salva a preferência, e as barras de rolagem ficam ocultas sem desativar a rolagem. A exclusão remove anúncios, fotos, perfil, registros de moderação, arquivos de Storage pertencentes ao usuário e a conta de autenticação com o e-mail ativo. A própria conta administradora não pode ser suspensa nem excluída pelo painel.

As páginas registram sessões conectadas pelo Supabase Realtime Presence sem enviar dados pessoais. A contagem representa conexões de navegador, não pessoas únicas. CPU, memória, disco do servidor e conexões são exibidos como percentuais quando as métricas do projeto estão disponíveis; banco e arquivos do Storage aparecem como tamanhos, pois a API não fornece a quota aplicável para calcular esses percentuais.

Na área de conta do anunciante autenticado, a opção “Monetização” abre uma tela em tela cheia com os planos Loja Grátis e Loja Parceira; a escolha preenche uma mensagem para o WhatsApp (82) 99386-9836. Ao atingir o limite grátis, a tela abre com a Loja Parceira selecionada; a mudança só vale após confirmação manual. As telas internas de conta, anúncios, favoritos e perfis ocupam a tela inteira em qualquer dispositivo. O X e o botão Voltar retornam à tela anterior pelo histórico do navegador; ao editar um anúncio, voltar retorna a “Meus anúncios”, e ao abrir um anúncio pelos favoritos, retorna à lista de favoritos. A alteração do nome, da foto e do banner fica agrupada na opção recolhida “Editar perfil”; os seletores indicam tamanhos recomendados de 400 x 400 px para foto de perfil, 1200 x 400 px para banner e 1200 x 1200 px para fotos de anúncios. A aba “Meus anúncios” agrupa as publicações por categoria e reorganiza os cards para celulares e tablets.

Anúncios da categoria “Serviços Locais” sempre exibem “A combinar”; o formulário não solicita preço e salva o valor como zero. Perfis sem foto exibem o leão como avatar padrão; a foto e o banner podem ser escolhidos da galeria. O perfil público mostra o nome abaixo da foto do anunciante sobre um banner responsivo, com um fundo padrão quando ainda não há banner.