# SpicyAPI for SillyTavern

A [SillyTavern](https://github.com/SillyTavern/SillyTavern) extension that makes pictures and short videos with [SpicyAPI](https://spicyapi.ai) models from inside your chats, and registers **SpicyAPI** as a Custom chat provider in SillyTavern's API Connections.

- `/spicy-img` and `/spicy-video` commands, plus SpicyAPI entries in the wand menu.
- An **Animate** button on pictures in the chat: turns the picture into a video clip.
- No prompt? The chat model you are connected to writes one from the current scene, and you can edit it before anything is generated.
- Every run is priced first and shown in US dollars. You set the amount above which the extension asks before spending, and a hard limit per run.
- Results are saved into SillyTavern and attached to the chat, hidden from the AI by default.
- Optional: use the character's avatar as a reference picture, with models that accept one.
- Optional, off by default: let the AI show a picture when the story calls for it, through a function tool or a tag in its reply, with a per-chat cooldown and a daily limit.
- Server-side API key storage through SillyTavern 1.20.0's `providerRequests` and `customProviders` APIs: the extension never reads or saves your raw API key.

This extension is built and maintained by the [SpicyAPI](https://spicyapi.ai) team. SpicyAPI is a paid, prepaid-balance API service (you need an account and balance; quotes are free and you pay only for what you run). Report extension issues on [GitHub](https://github.com/spicyapi-ai/sillytavern-spicyapi/issues); for account, billing or API questions, see [docs.spicyapi.ai](https://docs.spicyapi.ai).

Last verified with SillyTavern 1.20.1 on 2026-12-21.

![SpicyAPI settings panel in SillyTavern](docs/settings.png)

## Install

You need **SillyTavern 1.20.0 or later**, with `git` installed on the machine that runs SillyTavern, and a SpicyAPI account.

1. Open **Extensions** (the stacked cubes icon) and choose **Install extension**.
2. Paste `https://github.com/spicyapi-ai/sillytavern-spicyapi` and press **Install**.
3. Reload the page if SillyTavern asks you to.

To install by hand instead, clone this repository into `data/<your user>/extensions/` (just for you) or into `public/scripts/extensions/third-party/` (for every user) and reload SillyTavern.

## Set up

Open **Extensions > SpicyAPI**.

1. **API key.** Create one at [spicyapi.ai/console/keys](https://spicyapi.ai/console/keys) — we suggest a separate key for SillyTavern with a daily spending limit. Click **API Key** in the panel to open SillyTavern's built-in key manager and save it for `api.spicyapi.ai`. The key stays on your SillyTavern server and is never written to extension settings.
2. **Check connection.** Shows your balance when the key works.
3. **Models.** Pick a model for pictures, for videos from text, and for videos from a picture (Animate). Each list shows the starting price and groups models by content policy (Uncensored, Softened, Filtered), as published in the SpicyAPI catalogue. Leave **Automatic** to use the cheapest Uncensored model. Under each model you can change its main settings (aspect ratio, resolution, length, audio); settings marked `$` change the price, and the full price table is one click away.
4. **Spending.** See [Prices and spending protection](#prices-and-spending-protection).

> Upgrading from 0.1.0 or 0.2.0: any API key previously saved in `extension_settings.spicyapi` is removed automatically on startup. Click **API Key** once to save it in SillyTavern's server key manager instead.

### Connection and download route

All authenticated SpicyAPI calls (models, balance, quotes, task submission and polling) travel through your SillyTavern server via `providerRequests`, which injects the saved key for `api.spicyapi.ai`. Browser CORS settings do not affect API calls.

Finished pictures and videos are downloaded from their signed links (which carry no API key). By default the browser downloads them directly; if your network or browser blocks a file host, open **Connection** in the panel and choose:

- **Auto**: tries directly and falls back to SillyTavern's CORS proxy for any file host that cannot be reached.
- **Through SillyTavern's CORS proxy**: always downloads through the proxy.

The CORS proxy is off by default. Turn it on by setting `enableCorsProxy: true` in SillyTavern's `config.yaml` (or start SillyTavern with `--corsProxy`) and restart SillyTavern.

## Use it

### Commands

| Command | What it does |
| --- | --- |
| `/spicy-img [prompt]` | Makes a picture and posts it to the chat. Without a prompt, the connected chat model writes one from the scene. |
| `/spicy-video [prompt]` | Makes a video from text. |
| `/spicy-video image=last [prompt]` | Animates the most recent picture in the chat. `image=` also takes a picture URL. |
| `/spicy-task <task id>` | Adds the result of an earlier task to the chat, for example after **Stop waiting** or a page reload. |
| `/spicy-balance` | Returns your available balance in USD. |

Named arguments:

- `model=<id>` picks a model for this run only, for example `model=alibaba/z-image-turbo/text-to-image`. Press Tab after `model=` for the list.
- `edit=true` opens the prompt editor even when you typed a prompt.
- `quiet=true` saves the result and returns its path without posting it, for Quick Replies and STscript.
- `avatar=true` or `avatar=false` (pictures only) overrides the "use the character avatar" setting.

Examples:

```
/spicy-img a lighthouse on a cliff at dusk, wide shot
/spicy-video waves rolling onto a beach at sunrise
/spicy-video image=last slow push-in, hair moving in the wind
```

### Wand menu and the Animate button

The wand menu (next to the chat input) has **SpicyAPI picture**, **SpicyAPI video** and **SpicyAPI: animate last picture**.

Every picture in the chat has a film icon among its controls, and messages with a picture have the same icon in their **...** menu. It animates that picture with your image-to-video model and adds the clip to the same message.

### The prompt editor

With **Let me read and edit the prompt before generating** on (the default), runs without a typed prompt open an editor. It shows the model and the exact price, and the connected chat model starts writing a prompt from the scene; you can wait for it, type your own, or press **Write from the scene** again. The extension itself ships no prompts, presets, styles or example content: the words come from you or from your chat model.

### Where results go

Results are downloaded and saved into SillyTavern's image folder (`data/<user>/user/images/<character>/spicyapi_<task id>.png` or `.mp4`), then attached to the chat. New messages are hidden from the AI by default, so the next chat request does not send pictures to a model that cannot read them. Turn on **Let the AI see generated pictures and videos** to change that.

If you switch chats while something is generating, the result is saved but not added to the chat; the extension tells you where it is.

## Let the AI show pictures

Off by default. Turn on **Let the AI show a picture when the story calls for it** under **Extensions > SpicyAPI > Let the AI show pictures**, then choose how the chat model asks for a picture. You can use either way, or both.

### Function tool (chat APIs with tool calling)

The extension registers a function tool named `spicyapi_generate_image`. The chat model decides when a picture fits the scene and calls the tool with a description; the picture is posted as its own message and the model then continues the story. SillyTavern adds a small "Tool calls" note to the chat, as it does for every function tool.

You need:

- a Chat Completion API (API Connections > Chat Completion), with any source that supports tool calling, including **SpicyAPI** under Custom Providers;
- **Enable function calling** turned on in **AI Response Configuration** (the SpicyAPI panel shows whether it is on and has a button to turn it on);
- a chat model that supports tools. Every SpicyAPI chat model does.

While the tool is on, SillyTavern sends its definition with every chat request, and every call adds one more chat request (the one where the model continues the story). Both cost a few tokens on your chat API.

### Reply tag (any chat API)

Turn on **From a tag in the reply**. The chat model ends a reply with a tag like this:

```
<pic prompt="description of the picture">
```

The extension removes the tag from the message, so it is neither shown nor sent back to the AI, and posts the picture as its own message right after that reply (once no other reply is being written). `<pic prompt='...' />` and `<pic>description</pic>` work too. You can change the tag name.

With **Add this instruction to the prompt for me** on (the default), the extension adds this instruction to every normal generation, but not to quiet or impersonated ones:

> You can show the user a picture of the current moment in the story. When a picture would add to the scene, for example when a new place or character appears or the user asks to see something, end your reply with one tag in this form: `<pic prompt="description of the picture">`. In the description, say who is in the frame and how they look (describe them, do not only name them), what they are doing, the setting, the lighting and the camera framing, in under 60 words. Use at most one tag per reply, do not add one to every reply, and do not mention the tag in the story.

To use your own wording instead, turn that box off and put an instruction in your system prompt, character card or Author's Note. **Copy the instruction** puts the text above on the clipboard.

Only the first tag of a reply makes a picture. Greetings, messages added by commands and impersonated messages are left alone.

### Limits for automatic pictures

- **At most one picture every N replies** (default 3), counted per chat and stored with the chat. A picture the AI asks for during the cooldown is skipped, and the model is told to carry on without it. A picture that was declined, skipped or failed also starts the cooldown, so the same request does not come back on the very next reply.
- **Daily limit for automatic pictures** (default $0.50): what automatic pictures cost today, by your local date. The total is kept in this browser's local storage, so each browser and device keeps its own count. Leave it empty for no daily limit; 0 turns automatic pictures off.
- **Above the confirmation amount**: **Ask me first** (the default) shows the description the AI wrote and the price before anything is charged; **Skip the picture** skips it with a short notice.
- **Never spend more than** (per run) applies as for every other run.
- Automatic runs always use your picture model and never make videos. The prompt editor does not open for them; the description comes from the chat model.
- Like every other result, automatic pictures are hidden from the AI unless **Let the AI see generated pictures and videos** is on. Keep it off with chat models that only read text: SillyTavern sends visible pictures along with the chat, and such models reject them.

## Chat with SpicyAPI models

This extension registers **SpicyAPI** through SillyTavern 1.20.0's Custom Providers API, preconfigured for `https://api.spicyapi.ai/v1`. Registering never connects on its own or reads any key.

![SpicyAPI Custom Provider in SillyTavern API Connections](docs/chat-provider.png)

1. Open **API Connections** (the plug icon). Set **API** to **Chat Completion** and pick **SpicyAPI** under **Chat Completion Source > Custom Providers** (or click **Select SpicyAPI for chat** in **Extensions > SpicyAPI**).
2. Choose a saved key or enter your SpicyAPI key in SillyTavern's API key field. SillyTavern stores it on the server bound to `https://api.spicyapi.ai/v1`.
3. Press **Connect**, then pick a chat model (ids ending in `/chat`). Before the first connection, chat models loaded by the extension appear as suggestions; after connecting, SillyTavern reads `/v1/models` (which also lists image, video and audio models — pick one ending in `/chat`).

Note: SillyTavern keeps Chat Completion keys and host keys (`providerRequests`) in separate vault slots, so if you use both chat and picture/video generation you save the key once in each place.

Tips:

- Turn on **Streaming**. Long answers without streaming can time out, and SillyTavern only shows "Bad Request" for errors on non-streamed requests, while streamed requests show SpicyAPI's own error message.
- Reasoning models count their thinking against **Response (tokens)**. Set it to 2000 or more if answers come back empty or cut off.
- Sampling settings a model does not support are ignored rather than rejected.

## Prices and spending protection

- Before every run the extension asks SpicyAPI for a quote. Quotes are free and nothing is charged.
- **Ask before spending more than**: runs above this amount (default $0.10) need a confirmation. When the prompt editor already showed the price, pressing **Generate for $...** counts as that confirmation. Leave it empty to never ask; 0 asks every time.
- **Never spend more than**: runs that could cost more than this amount (default $1.00) are refused before anything is charged. Leave it empty for no limit.
- The panel shows what this browser session has spent.
- A submitted run keeps going on SpicyAPI even if you press **Stop waiting** or close the page, and it is billed if it succeeds. Use `/spicy-task <task id>` to collect it later.
- Failed runs are normally not charged. Some models charge for refused requests; their model page on spicyapi.ai says so.
- Errors are shown with SpicyAPI's own message and request id, which support can look up.

## Privacy

- **Your API key** stays on the SillyTavern server, inside SillyTavern's secrets file (`data/<user>/secrets.json`), never in extension settings. For pictures and videos, it is saved under the host key for `api.spicyapi.ai` and attached server-side by SillyTavern's `providerRequests` endpoint; the extension never sees or stores the raw key. For chat, SillyTavern stores the key in its Chat Completion key vault bound to `https://api.spicyapi.ai/v1`.
- **When data leaves your machine**: nothing is sent before you save an API key and run a command, click **Check connection**, or connect chat. When you generate, the prompt, the model settings and any reference picture (the character avatar, or the picture you animate) go through your SillyTavern server to `api.spicyapi.ai`. When your chat model writes a prompt or triggers an automatic picture, the chat context goes to whichever chat API SillyTavern is connected to, as with any other message.
- **The daily total for automatic pictures** is kept in this browser's local storage; the cooldown is stored in the chat's metadata.
- **Results** are stored in SillyTavern's own image folder on your machine. SpicyAPI keeps generated files for a limited time; see the privacy policy on [spicyapi.ai](https://spicyapi.ai).
- The extension sends no analytics and talks to nothing but your SillyTavern server and, when downloading signed output files, the result file link returned by SpicyAPI.

## Troubleshooting

- **"This extension requires SillyTavern 1.20.0 or newer"**: update SillyTavern to 1.20.0+ so the extension can use server-side key storage (`providerRequests`).
- **"No SpicyAPI key is saved for api.spicyapi.ai"**: click **API Key** in **Extensions > SpicyAPI**, add your key in SillyTavern's key manager and close the dialog.
- **"The result ... is ready, but it could not be downloaded"**: run `/spicy-task <task id>` to try again. If your browser blocks direct downloads from the file host, open **Connection**, switch **Download route** to **Auto**, and enable `enableCorsProxy: true` in SillyTavern's `config.yaml`.
- **"SillyTavern's CORS proxy is turned off"**: set `enableCorsProxy: true` in `config.yaml` and restart SillyTavern, or switch **Download route** back to **Direct**.
- **The prompt could not be written**: no chat model is connected, or it returned an error. Type a prompt instead.
- **The AI never shows a picture**: check that **Let the AI show pictures** is on and that the panel says the function tool is ready. Without tool calling, turn on the reply tag. The cooldown and the daily limit also stop automatic pictures; the panel shows today's total.
- **Every chat request fails after turning on the function tool**: the chat API or model rejects tools. Turn the function tool off and use the reply tag.

More about the API: [docs.spicyapi.ai](https://docs.spicyapi.ai) · SillyTavern guide: [docs.spicyapi.ai/docs/sillytavern](https://docs.spicyapi.ai/docs/sillytavern).

## Development

The extension is plain JavaScript modules with no build step and no dependencies. The tests cover the API client (`providerRequests` and signed download fallback), the Custom provider definition and legacy key cleanup, the catalogue logic, and the rules for automatic pictures (tag parser, cooldown and daily limit), and run under Node 20 or later:

```
npm test
```

## License

[MIT](LICENSE)
