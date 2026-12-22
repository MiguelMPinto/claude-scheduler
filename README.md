# Claude Scheduler

Aplicacao local para Windows que agenda tarefas para CLIs de IA (Claude Code, Codex, Gemini CLI) com o Windows Task Scheduler. Serve para usar a quota dos planos em horas em que nao estas a trabalhar.

## O que faz

- Cria tarefas com nome, projeto, ferramenta, modelo, dias ou data, hora e prompt.
- Executa o prompt diretamente, numa so fase e sem pedir confirmacoes.
- Trabalha numa branch separada, numa worktree propria. A tua pasta e a tua branch atual nao sao alteradas.
- Marca a tarefa como concluida quando corre bem e volta a tentar quando falha.
- Mostra a agenda, um calendario com as execucoes previstas e reais, e o ultimo resultado de cada tarefa.

## Requisitos

- Windows, Node.js 20.11 ou superior e git.
- Pelo menos um CLI instalado e com sessao iniciada: `claude`, `codex` ou `gemini`.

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

## Quando corre uma tarefa

- **Once**: uma vez, na data e hora escolhidas.
- **Every Day** ou dias da semana: nesses dias, ate correr bem uma vez. Depois para.
- **Keep repeating after it succeeds**: continua a correr sempre nesses dias.

Se uma execucao falhar, ha ate tres novas tentativas: ao fim de 15 minutos, 1 hora e 5 horas. As novas tentativas continuam na mesma branch. Se o CLI nao estiver instalado ou nao tiver sessao iniciada, nao ha nova tentativa: resolve o problema e volta a correr a tarefa.

Se o computador se desligar a meio, a tarefa aparece como interrompida, com a hora da proxima tentativa. Podes usar `Run Again` para nao esperar por ela.

Uma execucao que nao altera nada nao deixa uma branch vazia.

`Run Again` volta a ativar uma tarefa concluida ou que ja nao tem novas tentativas. Uma tarefa **Once** cuja data ja passou corre passados cerca de dois minutos. Alterar o prompt, o projeto ou o horario tem o mesmo efeito.

## Onde fica o trabalho

Por defeito, cada execucao cria uma branch `auto/<id>-<data>` a partir do ultimo commit do projeto. As alteracoes por commitar na tua pasta nao sao incluidas. No fim, o runner faz commit do que faltar e remove a worktree, que fica em `%LOCALAPPDATA%\claude-scheduler\worktrees`. Se houver ficheiros que nao cabem na branch, por exemplo outro repositorio git la dentro, a worktree e mantida e a tarefa mostra um aviso. O nome da branch aparece na lista de tarefas:

```powershell
git diff main...auto/<nome-da-branch>
```

Podes escolher um nome de branch fixo. `main`, `master` e a branch aberta no projeto nao sao aceites.

A opcao **None** corre diretamente na pasta do projeto, sem protecao. E a unica opcao para pastas que nao sao repositorios git.

> **Atencao:** o Claude corre com `--dangerously-skip-permissions` e o Gemini com `--approval-mode=yolo`. A worktree protege a tua branch, mas nao e uma sandbox: o agente pode aceder ao resto do computador. Agenda apenas prompts em que confias.

## Testar uma tarefa

`Test Run` executa a tarefa guardada em segundo plano, sem abrir janelas, e mostra o log no fim. E uma execucao real e gasta quota, mas usa sempre uma branch de teste propria e nao marca a tarefa como concluida. Se a tarefa tiver uma branch fixa, o teste parte dela sem a alterar.

No Claude, `opus`, `sonnet` e `haiku` usam sempre a versao mais recente. Para outro modelo, escolhe **Other model...** e escreve o nome.

## Configuracao opcional

Para usar um executavel especifico, cria `settings.json` na pasta da aplicacao:

```json
{ "tools": { "claude": { "path": "C:\\caminho\\claude.exe" } } }
```

As variaveis `CLAUDE_SCHEDULER_PORT` e `CLAUDE_SCHEDULER_DATA` mudam a porta e a pasta de dados.

## Acordar o PC automaticamente

As tarefas pedem ao Windows para acordar o PC a partir do sleep. Para isso funcionar, os temporizadores de reativacao tem de estar ativos. Enquanto uma tarefa corre, o runner pede ao Windows para nao suspender.

Se o PC estiver desligado a hora marcada, a tarefa corre depois de voltares a iniciar sessao, e o log regista o atraso.

> Nao funciona com o PC completamente desligado. Para isso, a unica opcao e configurar o BIOS (ver em baixo).

### Sleep → acordar automaticamente

**Passo 1 — Ativar wake timers no Windows**

1. Prime `Win + R`, escreve `powercfg.cpl` e prime Enter.
2. Clica em **Alterar definicoes do esquema** no plano de energia ativo.
3. Clica em **Alterar definicoes de energia avancadas**.
4. Expande **Suspensao → Permitir temporizadores de reativacao**.
5. Muda o valor para **Ativar**.
   - Em portatil, faz isto tanto em **Com bateria** como em **Ligado a corrente**.
6. Clica em OK.

### PC desligado → ligar automaticamente (BIOS)

Se o PC estiver completamente desligado, o Windows nao consegue ligar a maquina. A unica forma de o fazer e configurar um alarme no BIOS/UEFI:

1. Reinicia o computador e entra no BIOS/UEFI (normalmente com `Del`, `F2` ou `F10` durante o arranque; depende do fabricante).
2. Procura uma opcao chamada **RTC Wake**, **Power On By RTC Alarm**, **Resume By Alarm**, ou semelhante (normalmente em Power Management ou Advanced).
3. Ativa a opcao e define a hora a que o PC deve ligar.
4. Guarda e sai.

Nem todos os computadores suportam esta funcao. Consulta o manual da tua motherboard se nao encontrares a opcao.

## Testes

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
- O adaptador do Gemini CLI segue a documentacao, mas ainda nao foi testado com o CLI real.
- A aplicacao nao aumenta nem contorna os limites dos planos.
