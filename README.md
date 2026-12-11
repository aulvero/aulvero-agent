<p align="center">
  <img src="https://aulvero.github.io/aulvero-logo.png" width="120" alt="Aulvero">
</p>

<h1 align="center">Aulvero</h1>

<p align="center">A small AI assistant that runs on your computer and checks its answers against sources.</p>

```
curl -fsSL https://raw.githubusercontent.com/aulvero/aulvero-agent/main/install.sh | bash
aulvero
```

The installer puts Aulvero in `~/.local/share/aulvero` and the `aulvero` command in `~/.local/bin`
(macOS and Linux, no sudo). It uses your Node.js if it is version 22 or newer, and otherwise
downloads a private copy for Aulvero alone. It installs the latest release: CI publishes one each
time `main` passes its tests, and Aulvero checks for a new release (and new models) every time it
starts, then updates itself when you quit. Options, after `| bash -s --`: `--version 0.1.3` to
install (or go back to) a given release, `--ref main` to build from the source code, `--uninstall`
to remove Aulvero.
To remove it, type `aulvero delete`: it removes the program and asks whether to delete your
settings, conversations and models in `~/.aulvero` too (`--all` or `--keep-data` to answer ahead).
With Node.js 22+, `npm install -g aulvero` works too.

Aulvero runs the open [Aulvero models](https://aulvero.github.io/models/aulvero-1/) (Heron, Kestrel)
on your own computer: your conversations never leave it. The model downloads from Hugging Face the
first time (about 2 GB, or 500 MB with `--dtype q8`); after that it works offline.

## Answers you can trust

Small models make things up, especially names, dates and numbers. Aulvero doesn't let them:

```
> When was the Eiffel Tower built and how tall is it?

⏺ Wikipedia("Eiffel Tower built tall")
  ⎿  Eiffel Tower, List of names on the Eiffel Tower, Gustave Eiffel
⏺ Wikidata("Eiffel Tower")
  ⎿  9 facts

⏺ The Eiffel Tower was built in 1889 for the 1889 Universal Exposition in Paris.
  It is 330 metres (1,083 ft) tall.
  ✓ Checked against 2 sources
    [1] Eiffel Tower · Wikipedia https://en.wikipedia.org/wiki/Eiffel_Tower
```

For each question, the harness (not the model) decides what to look up:

1. **Look it up.** Facts come from Wikipedia and Wikidata, in English or French. Aulvero can also
   read files (`@notes.md`), web pages (paste a link) and text piped in.
2. **Answer from the sources.** The best passages go into the prompt as numbered sources.
3. **Check every claim.** Each name and number in the answer must appear in the sources, next to
   what the sentence says about it. Unsupported sentences are removed.
4. **Never guess.** If the answer doesn't pass the check, Aulvero quotes the sources word for word.
   If the sources don't answer the question, it says so.

Maths goes to a calculator, and the date comes from your computer's clock. Conversation and
writing (a haiku, an email) go to the model alone.

| You see | Meaning |
| --- | --- |
| `✓ Checked against N sources` | every fact in the answer is in the sources |
| `❝ Quoted from the sources` | the sources' own words: the model's answer didn't pass the check |
| `✓ Exact` | computed (maths, date) |
| `⚠ Not checked` | lookups are off (`/web on` to turn them on) |

## Use

```
aulvero                                  start a conversation
aulvero "who discovered penicillin?"     start with a question
aulvero -p "quelle est la hauteur du mont Blanc ?"     print the answer and exit
aulvero -p --json "how many moons does Mars have?"     answer, verdict and sources as JSON
cat notes.txt | aulvero -p "what are the deadlines?"   answer from a file
aulvero --continue                       continue the last conversation in this folder
```

In a conversation: `/help`, `/model`, `/models`, `/sources`, `/web on|off`, `/lang auto|en|fr`,
`/config`, `/update`, `/clear`, `/exit`. Press Esc to interrupt an answer, ↑ to get a previous
prompt back, and type `\` then Enter for a new line.

### Models

```
aulvero models                 on this computer and on Hugging Face
aulvero models pull kestrel    download a model
aulvero models rm heron        delete one
aulvero --model kestrel        use one (or /model kestrel)
```

| Model | Size | |
| --- | --- | --- |
| `heron` | 500M | the default, best answers |
| `kestrel` | 250M | faster on older computers |

`--model` also takes a Hugging Face repo id (`Aulvero/Heron-1-500M`) or a folder with an ONNX
model. `--dtype q8` uses 8-bit weights: a download about 4× smaller, with slightly less accurate
answers.

### Updates

Aulvero checks once a day for a new version of itself (on GitHub if you used the installer, on npm
if you used `npm install -g`) and of the models (on Hugging Face). When a new model is released,
you're told and can switch with `/model`. When a new Aulvero is released, it installs itself when
you quit. Turn this
off with `aulvero config set autoUpdate off`, or update by hand with `aulvero update`.

### Settings

`aulvero config` lists them, `aulvero config set <key> <value>` changes one. Everything lives in
`~/.aulvero` (or `$AULVERO_HOME`): settings, conversations, downloaded models.

| Setting | Default | |
| --- | --- | --- |
| `model` | `heron` | default model |
| `web` | `on` | look things up to check answers |
| `language` | `auto` | `auto`, `en` or `fr` |
| `dtype` | `auto` | `fp32`, `q8`, `q4` |
| `autoUpdate` | `on` | install new versions when a session ends |
| `braveApiKey` | | a [Brave Search API](https://brave.com/search/api/) key, to search the whole web |
| `searxngUrl` | | or your own [SearXNG](https://docs.searxng.org/) instance (JSON API on) |

Without a search key, Aulvero searches Wikipedia and Wikidata, which covers most factual questions.

## Privacy

The model runs on your computer. To check a factual question, Aulvero sends **that question**
(never the rest of the conversation, your files or piped text) to Wikipedia and Wikidata, and to
Brave or SearXNG if you set them up. Links you paste are fetched. It also contacts npm and Hugging
Face to check for updates. `--no-web` (or `/web off`) and
`AULVERO_OFFLINE=1` turn all of this off.

## Live mode: the model that improves itself

`aulvero live` is the agent's side of **CAM**, the Continuous Autonomous Model (see
[aulvero-cam](https://github.com/aulvero/aulvero-cam)). It runs all the time and:

- answers the practice tasks CAM hands out in its exchange folder (`~/.aulvero-cam/exchange`,
  or `--exchange DIR`, or `$CAM_EXCHANGE`);
- asks CAM for more practice on the kind of task it does worst at: the model's own goals;
- switches to the new model when CAM promotes one, and goes idle when CAM is stopped.

It never sees the right answers. CAM keeps them, scores every answer itself, and trains a new
model at night that goes live only if it is better and nothing got worse.

```bash
aulvero live            # keep practising
aulvero live --once     # answer what is waiting, then exit
```

Live mode answers only CAM's tasks. Your conversations are never used for practice or
training.

## Develop

```
git clone https://github.com/aulvero/aulvero-agent && cd aulvero-agent
npm install
npm run dev -- --model HuggingFaceTB/SmolLM2-360M-Instruct   # any ONNX chat model works for testing
npm test
```

| | |
| --- | --- |
| `src/router.ts` | decides how a message is answered (look up, calculate, chat) |
| `src/tools/` | Wikipedia, Wikidata, web search, pages, files, calculator |
| `src/grounding.ts` | picks passages, checks answers claim by claim, quotes sources |
| `src/agent.ts` | the turn: route → tools → answer → check → retry → quote |
| `src/engine.ts` | runs the model with Transformers.js (ONNX Runtime) |
| `src/ui/` | the terminal interface (Ink) |

To make a trained checkpoint runnable by Aulvero (ONNX, 8-bit and 4-bit weights, tokenizer fixes):

```
pip install "optimum[onnxruntime]" onnxruntime onnx-ir
python scripts/export_onnx.py path/to/checkpoint out/ --q4
aulvero --model out/
```

## License

GPL-3.0-or-later. The models have their own licenses: see their Hugging Face pages.
