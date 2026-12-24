# Claude Scheduler

Aplicacao local para Windows que agenda tarefas para CLIs de IA (Claude Code, Codex, GitHub Copilot, Antigravity, Gemini CLI) com o Windows Task Scheduler. Serve para usar a quota dos planos em horas em que nao estas a trabalhar.

## O que faz

- Cria tarefas com nome, projeto, ferramenta, modelo, esforco, dias ou data, hora e prompt.
- Executa o prompt diretamente, numa so fase e sem pedir confirmacoes.
- Trabalha numa branch separada, numa worktree propria. A tua pasta e a tua branch atual nao sao alteradas.
- Marca a tarefa como concluida quando corre bem e volta a tentar quando falha.
- Pode dar ao agente o historico do projeto e continuar uma sessao anterior.
- Envia o resultado para o GitHub num pull request e mostra se os testes de la passaram. Nunca faz merge.
- Mostra a agenda, um calendario com as execucoes previstas e reais, e os detalhes de cada execucao: duracao, ficheiros alterados, commits, tokens e resposta final.

## Requisitos

- Windows, Node.js 20.11 ou superior e git.
- Pelo menos um dos CLIs em baixo, instalado e com sessao iniciada.
- Opcional, para enviar o resultado para o GitHub: [GitHub CLI](https://cli.github.com) com `gh auth login` feito.

## Instalar e arrancar

```powershell
npm install
```

```powershell
.\launcher.bat
```

O launcher arranca o servidor, se ainda nao estiver ativo, e abre `http://127.0.0.1:3000`. Em alternativa, usa `npm start`. Para criar um atalho no Ambiente de Trabalho:

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

### Depois de atualizar a aplicacao

1. Fecha a janela **Claude Scheduler Server**, que esta minimizada na barra de tarefas. Sem isto, continua a correr a versao antiga.
2. Corre `npm install` e abre a aplicacao outra vez.
3. Corre o `setup.ps1` outra vez, para o atalho ficar com o icone novo.

Um atalho afixado na barra de tarefas tem de ser afixado de novo.

## Ferramentas

| Ferramenta | Comando | Como instalar | Testada com o CLI real |
|---|---|---|---|
| Claude Code | `claude` | [Documentacao](https://code.claude.com/docs) | Sim |
| Codex | `codex` | `npm install -g @openai/codex` | Sim |
| GitHub Copilot | `copilot` | `npm install -g @github/copilot` | Nao |
| Antigravity | `agy` | [Documentacao](https://antigravity.google/docs/getting-started?tab=cli) | Nao |
| Gemini CLI | `gemini` | `npm install -g @google/gemini-cli` | Nao |

As que nao foram testadas seguem apenas a documentacao oficial. Faz um `Test Run` antes de confiares nelas.

A pagina mostra que ferramentas estao instaladas. Depois de instalares uma, usa `Check again`. Se continuar a nao aparecer, fecha e volta a abrir o scheduler. O Antigravity precisa do seu CLI, que e separado do editor.

O **esforco** diz quanto o modelo deve pensar. Vazio usa o valor normal do CLI. Mais esforco gasta mais quota, e nem todos os modelos aceitam todos os niveis. O Gemini CLI nao tem esta opcao.

## Escolher o projeto

`Choose folder` abre a lista de pastas, com os projetos recentes e uma marca nas pastas que sao repositorios git. Tambem podes escrever ou colar o caminho, incluindo o de uma pasta de rede (`\\servidor\partilha`).

A lista mostra so pastas, nunca ficheiros, e no maximo 1000 de cada vez. As pastas escondidas sao reconhecidas pelo nome (por exemplo `.cache` ou `AppData`), por isso algumas podem aparecer na mesma.

## Quando corre uma tarefa

- **Once**: uma vez, na data e hora escolhidas.
- **Every Day** ou dias da semana: nesses dias, ate correr bem uma vez. Depois para.
- **Keep repeating after it succeeds**: continua a correr sempre nesses dias.

Se uma execucao falhar, ha ate tres novas tentativas: ao fim de 15 minutos, 1 hora e 5 horas. As novas tentativas continuam na mesma branch. Se o CLI nao estiver instalado ou nao tiver sessao iniciada, nao ha nova tentativa: resolve o problema e volta a correr a tarefa.

Se o computador se desligar a meio, a tarefa aparece como interrompida, com a hora da proxima tentativa. Se so o processo da execucao parar, com o computador ligado, ela continua sozinha em cerca de 10 minutos, na mesma branch e sem perder o que ficou por gravar (nas tarefas guardadas a partir desta versao). Matar a execucao de proposito faz o mesmo: para a travar, desativa a tarefa. Podes usar `Run Again` para nao esperar.

Uma execucao que nao altera nada nao deixa uma branch vazia.

`Run Again` volta a ativar uma tarefa concluida ou que ja nao tem novas tentativas. Uma tarefa **Once** cuja data ja passou corre passados cerca de dois minutos. Alterar o prompt, o projeto ou o horario tem o mesmo efeito.

## Onde fica o trabalho

Por defeito, cada execucao cria uma branch `auto/<id>-<data>` a partir do ultimo commit do projeto. As alteracoes por commitar na tua pasta nao sao incluidas. No fim, o runner faz commit do que faltar e remove a worktree, que fica em `%LOCALAPPDATA%\claude-scheduler\worktrees`. Se houver ficheiros que nao cabem na branch, por exemplo outro repositorio git la dentro, a worktree e mantida e a tarefa mostra um aviso. O nome da branch aparece na lista de tarefas:

```powershell
git diff main...auto/<nome-da-branch>
```

Podes escolher um nome de branch fixo. `main`, `master` e a branch aberta no projeto nao sao aceites.

A opcao **None** corre diretamente na pasta do projeto, sem protecao. E a unica opcao para pastas que nao sao repositorios git.

### Permissoes

Em **Permissions** escolhes o que a ferramenta pode fazer sem ninguem a responder:

| Ferramenta | Modos (o primeiro e o que vem escolhido) |
| --- | --- |
| Claude Code | Bypass permissions, Auto, Accept edits, Plan only |
| Codex | Sandbox, Auto, Read only, Bypass permissions |
| Copilot, Antigravity e Gemini | Bypass permissions |

### Trabalhar ate um limite

Com o Claude Code, **Work until** pode ser uma percentagem do limite de utilizacao. A execucao pode entao durar ate 5 horas e para quando o limite de 5 horas ou o semanal chega a essa percentagem. O que estiver feito fica guardado na branch. Se a execucao ja comecar nessa percentagem ou acima, a tarefa nao fica concluida nem gasta uma tentativa: uma tarefa **Once** volta a tentar 5 horas depois (limite de 5 horas) ou 24 horas depois (limite semanal), uma tarefa repetida espera pela data seguinte, e um teste manual nao marca nada. Sem percentagem, cada execucao tem no maximo 60 passos e uma hora.

> **Atencao:** em **Bypass permissions** a ferramenta corre qualquer comando sem perguntar. A worktree protege a tua branch, mas nao e uma sandbox: o agente pode aceder ao resto do computador. Agenda apenas prompts em que confias.

## Historico do projeto

Com **Include recent project history**, o agente recebe antes do prompt um resumo curto dos commits recentes e das execucoes anteriores da aplicacao nesse projeto. Gasta mais alguns tokens. Se o prompt comecar por `/`, o resumo nao e enviado, para os comandos continuarem a funcionar.

Podes tambem escolher uma sessao anterior desse projeto, do Claude Code, do Codex ou do Copilot:

- **Mesma ferramenta, no Claude e no Codex**: continua a partir de uma copia. A sessao original nao muda. Sessoes longas gastam mais quota.
- **Outros casos**: o agente recebe um excerto da conversa.

O que e enviado a quem:

- O texto de uma sessao so chega a outra empresa se escolheres essa sessao numa tarefa de outra ferramenta. A pagina avisa.
- As respostas finais de execucoes anteriores so sao enviadas a ferramenta que as escreveu. As outras recebem apenas data, ferramenta, resultado, branch e pull request.
- As mensagens dos commits recentes sao enviadas a ferramenta da tarefa, sem os autores.

Se a sessao escolhida desaparecer, a tarefa corre sem ela e mostra um aviso. As sessoes do Antigravity e do Gemini nao podem ser listadas.

## Verificar no GitHub

Com **Send the result to GitHub and test it there**, uma execucao agendada que corra bem e tenha commits envia a sua branch para o GitHub e abre um pull request. A pagina mostra depois se os testes do GitHub passaram. O merge e sempre teu. Se o GitHub nao estiver disponivel, a tarefa corre na mesma e a pagina diz o que falta. Tarefas novas trazem esta opcao ligada; as que ja tinhas ficam com ela desligada.

Execucoes falhadas e `Test Run` nao sao enviadas sozinhas. Podes envia-las com `Send to GitHub`.

O envio para e espera por ti quando:

- a branch inclui commits teus que ainda nao estao no GitHub;
- ha ficheiros ou linhas que parecem conter passwords ou chaves;
- a execucao alterou os workflows do GitHub.

Usa `Review and send` para veres o motivo e decidires. O pull request nao inclui o prompt, o nome da tarefa, caminhos do teu computador nem o log, mas as mensagens dos commits do agente ficam visiveis. Num repositorio publico, qualquer pessoa pode ver a branch e o pull request.

Se o projeto nao tiver testes no GitHub, a execucao aparece como nao verificada. `Propose a workflow` mostra um ficheiro de testes para projetos Node ou Python e, se confirmares, abre um pull request com ele.

Limites:

- `Checks passed` quer dizer que os testes passaram, nao que o codigo esta certo. O agente tambem pode alterar os testes. Le sempre as alteracoes.
- A procura de chaves so conhece os formatos mais comuns.
- Os agentes sao impedidos de fazer push, mas isso e uma protecao contra enganos, nao uma sandbox: um agente com todas as permissoes consegue contorna-la.
- Essa protecao cobre enderecos que comecam por `https://`, `ssh://` ou `git@`. Nao cobre nomes definidos no teu SSH (`trabalho:dono/repo`), outros utilizadores de SSH (`org-123@github.com:dono/repo`), pastas locais ou de rede, nem remotos com `pushurl` ou `pushInsteadOf` proprios.
- Branches criadas por versoes antigas desta aplicacao tem o nome da tarefa na mensagem do commit automatico. Se as enviares, esse nome fica visivel.
- So funciona com o github.com. Se o repositorio so testar alguns ramos, um pull request para outro ramo pode ficar sem testes.
- Se uma falha de rede impedir o envio, o resultado da tarefa mantem-se. Usa `Try again`.

## Testar uma tarefa

`Test Run` executa a tarefa guardada em segundo plano, sem abrir janelas, e mostra o log no fim. E uma execucao real e gasta quota, mas usa sempre uma branch de teste propria e nao marca a tarefa como concluida. Se a tarefa tiver uma branch fixa, o teste parte dela sem a alterar.

No Claude, `opus`, `sonnet` e `haiku` usam sempre a versao mais recente. Para outro modelo, escolhe **Other model...** e escreve o nome.

## Configuracao opcional

Para usar um executavel especifico, cria `settings.json` na pasta da aplicacao:

```json
{ "tools": { "claude": { "path": "C:\\caminho\\claude.exe" } } }
```

As variaveis `CLAUDE_SCHEDULER_PORT` e `CLAUDE_SCHEDULER_DATA` mudam a porta e a pasta de dados. Cada pasta de dados so pode ter um servidor aberto.

## Manter o PC acordado

Muitos portateis recentes usam Modern Standby (ve com `powercfg /a`, "S0") e uma tarefa agendada nao os acorda de forma fiavel: corre so quando o PC sair da suspensao. Por isso, o que funciona e nao o deixar adormecer.

Com **Keep the computer awake** (ligado nas tarefas novas), um processo escondido pede ao Windows para nao suspender durante as 12 horas antes de cada inicio e ate 10 minutos depois. O ecra pode apagar. Termina quando nenhuma tarefa espera por ele e nao altera os planos de energia.

So funciona:

- ligado a corrente (com bateria o pedido e retirado);
- com a tampa aberta;
- sem escolher Suspender nem carregar no botao de energia.

Enquanto alguma tarefa o pedir, a aplicacao poe um ficheiro `claude-scheduler-awake-*.vbs` na pasta Arranque do Windows (`shell:startup`), para o processo voltar a arrancar quando inicias sessao, sem abrires a aplicacao. O ficheiro e removido quando nenhuma tarefa precisa. A pagina diz se o PC esta a ser mantido acordado, se esta com bateria ou se o processo nao esta a correr.

Enquanto uma tarefa corre, o runner tambem pede ao Windows para nao suspender.

As tarefas continuam a pedir ao Windows para acordar o PC (precisa dos temporizadores de reativacao ativos, em **Opcoes de energia avancadas → Suspensao**), mas nao contes com isso. Se o PC estiver suspenso ou desligado a hora marcada, a tarefa corre depois, e o atraso fica registado.

> Nao funciona com o PC completamente desligado. Para isso, a unica opcao e configurar o BIOS (ver em baixo).

### PC desligado → ligar automaticamente (BIOS)

Se o PC estiver completamente desligado, o Windows nao consegue ligar a maquina. A unica forma de o fazer e configurar um alarme no BIOS/UEFI:

1. Reinicia o computador e entra no BIOS/UEFI (normalmente com `Del`, `F2` ou `F10` durante o arranque; depende do fabricante).
2. Procura uma opcao chamada **RTC Wake**, **Power On By RTC Alarm**, **Resume By Alarm**, ou semelhante (normalmente em Power Management ou Advanced).
3. Ativa a opcao e define a hora a que o PC deve ligar.
4. Guarda e sai.

Nem todos os computadores suportam esta funcao. Consulta o manual da tua motherboard se nao encontrares a opcao.

## Testes

Precisam de Node.js 22 ou superior.

```powershell
npm test
```

```powershell
npm run test:e2e
```

O segundo comando cria tarefas temporarias no Task Scheduler real, com um CLI falso, e apaga-as no fim. Nenhum dos dois gasta quota.

## Limitacoes

- As tarefas so correm com a tua sessao do Windows iniciada, mesmo que bloqueada.
- Cada execucao para ao fim de 60 minutos.
- O custo mostrado vem do Claude e e uma estimativa a precos da API. Nao e o que pagas num plano.
- A aplicacao nao aumenta nem contorna os limites dos planos.
