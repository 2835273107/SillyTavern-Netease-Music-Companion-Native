# Changelog

## 2.2.0

- **Floating Lyrics Ball Yield, Panel Button & Optional Single-Line Slim Pill (`悬浮歌词面板键与单句细胶囊模式`)**: Automatically hides the desktop floating music capsule while floating lyrics is active (restoring it on close without mutating the saved toggle), adds an open/close panel button (`panel`) and one-tap single-line mode toggle (`单`) to the floating lyrics toolbar, and introduces an optional ~34px single-line rounded pill mode (`单句细胶囊模式`) with viewport-edge toolbar clamping so lyrics minimize chat text occlusion.
- **NetEase Native Heartbeat Mode (`网易云原生心动模式`)**: Added `GET /intelligence-list` (`/playmode/intelligence/list`), integrated Heartbeat Mode as the 4th playback mode (`列表循环` → `单曲循环` → `随机播放` → `心动模式`) and as a dedicated `心动模式` action button inside `我喜欢的音乐`, supporting uninterrupted active-song queue continuation, automatic background tail refills, and multi-account token isolation.
- **Persistent Character Recommendation History (`角色荐歌记录`)**: Preserves full character recommendation quotes (up to 160 chars) across `新建歌单`, `添至已有歌单`, and `自动选下一首`, surfaced via a new `角色荐歌记录` collapsible card in the `挑歌` tab (with `全部 / 当前角色` filtering, click-to-play, single delete, and inline two-tap clear) plus a live quote echo below the artist name in the `播放` tab.
- **Secondary API Relocated to Settings (`设置 → 副 API`)**: Moved independent Secondary AI configuration out of the Player tab's playback preferences sheet into its own `副 API` sub-tab inside `设置`.

## 2.1.1

- **Unified Song + Playlist Search in Discover (`发现` 歌曲与歌单联合搜索)**: Moved song search out of the player playlist drawer (keeping the drawer focused on `歌单 / 曲目`) into the top of the `发现` tab, backed by `GET /discover/search` (`type=all|songs|playlists`) so a single search returns matching songs (with album cover thumbnails, instant playback, and `播放全部`) and playlists side by side with `全部 / 单曲 / 歌单` filtering and pagination.
- **Minimalist Copy & Compact Daily Recommendation Banner**: Condensed the Daily Recommendation hero into a clean single-row banner with icon actions, and stripped redundant explanatory text across the player, discover, curate, and extension drawer views.

## 2.1.0

- **Dedicated Discover Tab & Daily Recommendation Hero (`发现` & `每日推荐`)**: Promoted Discover to a primary bottom navigation tab with a NetEase-style Daily Recommendation hero banner (calendar badge, one-click Play / Shuffle / Tracklist preview) and a full-height playlist plaza supporting personalized recommendations, official charts (`排行榜`), category tags, and playlist keyword search.
- **Play Modes, Tracklist Quick Actions & Like (`我喜欢的音乐`)**: Added a three-way playback mode cycle (`列表循环` → `单曲循环` → `随机播放`, with history-aware Previous in shuffle mode and `播放全部 / 随机播放` headers in tracklists), a left-aligned heart button that syncs with NetEase `/likelist` and `/like` under `expectedAccountUid` + `accountEpoch` guards, and a compact diagonal `词 / 译` three-state desktop lyrics button (`关闭` → `只显示歌词` → `歌词 + 翻译`).
- **Prompts Consolidated into Settings**: Moved `提示词` into the `设置` tab's segmented sub-navigation (`账号 / 皮肤 / 歌词 / 提示词`) to keep the bottom bar clean at 5 primary tabs (`播放 · 发现 · 挑歌 · 一起听 · 设置`).
- **One-Line Mobile / Termux Install, Update & Doctor Script (`mobile-update.sh`)**: Added an idempotent Termux/Linux installer and `--doctor` diagnostic tool that auto-locates SillyTavern, deduplicates conflicting extension/plugin copies while backing up `config.json`, enables `enableServerPlugins: true`, and preserves `netease-api-runtime` dependencies.

## 2.0.3

- **Mobile Floating Ball & Lyrics Visibility Fix**: On mobile SillyTavern (`body { position: fixed }` plus `html` transform), the root element collapses to 0px height and bottom-anchored fixed overlays were pushed off-screen. The floating capsule and floating lyrics are now anchored from the top with `100dvh` + safe-area insets, placed above the chat input on narrow screens without overlapping, and the floating window uses `dvh` max height.
- **Touch Dragging & Re-Layout**: Added `touch-action: none` to the capsule and window drag bar, a larger touch drag threshold, re-clamping on `visualViewport` resize / orientation change / keyboard show-hide, re-applying the saved lyrics position when the panel is shown, and removed sticky hover lift on touch devices.

## 2.0.2

- **Multi-Device Account & Playlist Isolation**: Bound every tab's API & audio requests to its own `accountId` + `expectedAccountUid` (`X-NMCNative-Account` / `X-NMCNative-Account-Uid`) and explicit `playlist_id` / `expected_playlist_id`, preventing cross-device account switching or playlist changes from misdirecting comments, private messages, or added tracks.
- **Account Lifecycle, QR Re-Login Cleanup & Safe Recipient Verification**: Cleared cached DM contacts, history, generated replies, room cache, and stale target playlists on QR re-login; activated newly added accounts immediately; allowed deleting active accounts when multiple accounts exist; stopped auto-selecting unrelated DM contacts when `user_netease_id` is absent from recent messages; labeled the recipient on `让角色聊这首`, required confirmation when messaging a non-default recipient, and reported the actual NetEase recipient name.
- **Empty/Malformed JSON & Social Output Guards**: Prevented empty JSON replies (`{"messages":[]}`, `{}`, `[]`) or truncated JSON fragments from falling back to plain-text DM/comment submission.
- **Player, Search, Dedup & Tool Accuracy Fixes**: Prioritized the active player track for comments and `加入当前歌` after track switches; cleared in-memory lyrics synchronously before `audio.play()` to eliminate fast-switch lyric races; preserved search results when `/lyric` returns `503`; synced newly created playlists into `#nmcnativePlayerPlaylist` for immediate playback; excluded session-commented songs (and variants) from new playlist/track selection; strictly required matching `entry.id` in playback URL resolution; and returned `ok: false` from `netease_companion_play` when browser autoplay is blocked.
- **Listen Together & Secondary AI Completeness**: Queried live `/listentogether/status` on `/together/leave` after restarts, prioritized live `roomId` over stale `roomCache`, refreshed song metadata whenever `targetSongId` differs from `status.songId`, honored `local` vs `native` mode switching (`/together/native/stop`), distinguished `nativeInviteSent: false` / `alreadyActive: true` in room creation feedback, injected full character card (`description`, `personality`, `scenario`, `mes_example`, user persona) and recent SillyTavern chat history into Secondary AI requests, sampled `autoNext` candidates across large queues while strictly excluding `currentId`, and tightened `apiHealthCheck` against `404` / non-NetEase port collisions.

## 2.0.1

- **Fixed Playback `-460` Risk-Control & Consecutive Song Switching**: Prioritized `weapi` / `api` playback URL resolution before `eapi`, bypassed `NeteaseCloudMusicApi`'s `POST` `apicache` (which ignored `req.body` and replayed the first song's audio URL, lyrics, and playlist tracks for 2 minutes), enforced strict `entry.id === expectedSongId` validation, disabled browser caching on `/song-audio/:songId`, and removed global `withBusy` lockouts from track/transport clicks so switching songs and clicking Next respond immediately.
- **Quick Playlist Drawer & Auto-Play**: Added a `[☰ 歌单]` button right next to the Play button to toggle a compact vertical playlist drawer in place, and enabled immediate auto-play of the first track whenever a playlist is selected.
- **Draggable & Click-Through Lockable Desktop Lyrics**: Enabled full-card dragging anywhere on the floating lyrics panel when unlocked, and added one-click position locking (`🔒 锁定`) that makes the entire lyrics overlay immovable and click-through (`pointer-events: none`) with a hover-proximity `🔒 已锁定 · 解锁` pill, a transport bar quick-lock toggle, and a settings lock checkbox + reset-to-center button.

## 2.0.0

Major 2.0 milestone release consolidating the full UI overhaul, multi-entry floating experience, floating lyrics customizer, rewritten prompt engine, and end-to-end security & concurrency hardening:

- **Ground-up UI & Multi-Entry Workspace**: Unified the Extensions drawer with native SillyTavern styling, introduced an optional draggable Apple Music frosted-glass floating window with Light / Dark mode, a mini floating player capsule, a Quick Reply bar button above `#send_form`, and an Extensions Magic Wand menu entry — docking and undocking without interrupting audio playback.
- **Customizable Floating Lyrics (`悬浮歌词美化`)**: Added 6 one-click presets (`默认毛玻璃`, `纯净透明`, `绯红微光`, `冰青霓虹`, `映画字幕`, `水墨宣纸`), custom colors & hex inputs, `0%–100%` backdrop opacity and `0–32px` frosted blur, 7 CJK/Western font stacks + sanitized custom font family input, typography controls (`13–32px`, weight, alignment, max width), and text effects (`无特效 / 柔和阴影 / 清晰外描边 / 氛围霓虹发光`).
- **Built-in Prompt System & Style Presets**: Rewrote all 10 built-in generation prompt templates and bundled 4 switchable style presets (`默认 · 均衡百搭`, `日常恋爱感 · 亲昵陪伴`, `冷淡简短风 · 克制少言`, `深夜电台感 · 细腻走心`).
- **Security & Concurrency Hardening**: Locked account switching during in-flight AI generation, bound DM replies to the loaded contact token, escaped SillyTavern `{{…}}` macros in external NetEase content, enforced HTTPS + header-based cookies for public NetEase API hosts, and removed `--remote-allow-origins=*` from official client CDP launches.

## 1.16.0

- Opened full floating lyrics appearance customization (`悬浮歌词美化`) with a live
  preview card and a quick palette shortcut right on the floating lyrics toolbar.
- Added 6 one-click floating lyrics style presets (`默认毛玻璃`, `纯净透明`, `绯红微光`,
  `冰青霓虹`, `映画字幕`, `水墨宣纸`), including borderless `0%` transparent desktop
  lyrics with auto-hiding hover capsule controls.
- Added custom color pickers and hex inputs for primary lyrics, translation /
  sub-lines and backdrop surface, plus backdrop opacity (`0%–100%`), frosted
  blur (`0–32px`) and border/shadow toggles.
- Added 7 built-in CJK/Western font stacks (`系统默认`, `圆润幼圆`, `典雅宋体`, `温润楷体`,
  `清秀仿宋`, `映画衬线`, `等宽极客`) plus sanitized custom local/web font family input,
  adjustable font size (`13–32px`), weight, alignment, width and text effects
  (`无特效 / 柔和阴影 / 清晰外描边 / 氛围霓虹发光`).

## 1.15.0

- Unified the extension drawer inside SillyTavern's Extensions panel with native
  SillyTavern styling, and added an optional draggable Apple Music frosted-glass
  floating window with one-click Light / Dark mode switching.
- Added optional multi-entry shortcuts: a draggable mini floating player capsule,
  a Quick Reply bar button above the chat input box, and an Extensions Magic Wand
  menu entry, each individually toggleable.
- Rebuilt the player, playlist cover shelf, flat borderless track list and bottom
  5-tab bar (`播放 / 挑歌 / 一起听 / 账号 / 提示词`), keeping playback seamless when
  docking or undocking the floating window.
- Rewrote all 10 built-in prompt templates and preloaded 4 switchable style
  presets (`默认 · 均衡百搭`, `日常恋爱感 · 亲昵陪伴`, `冷淡简短风 · 克制少言`,
  `深夜电台感 · 细腻走心`).
- Security and concurrency hardening: locked account switching during generation,
  bound DM replies to the loaded contact token, neutralized SillyTavern macro
  syntax in external NetEase content, enforced HTTPS + header-based cookies for
  public Netease API hosts, and removed `--remote-allow-origins=*` from CDP.

## 1.14.0

- Added a Prompts tab. Every background generation prompt (playlist planning,
  song picking, auto next, song comments, private replies, listening notes)
  and the shared system guards can now be edited.
- Prompts are saved in named groups; switch, copy, rename or delete groups,
  and reset any single prompt to its default.
- Export the current group or all groups as JSON and import templates shared
  by others. Imports are added as new groups and never overwrite existing ones;
  exported files contain only prompt text.

## 1.13.1

- Floating lyrics are now transparent by default: only the lyric text is shown
  over the page. Click the lyrics to show the background and controls, click
  again or anywhere outside to hide them.
- Rewrote the README with a quick start, feature overview and troubleshooting
  table.

## 1.13.0

- Reorganized the panel into clearer sections with icon tabs, section titles
  and grouped secondary options, plus larger touch targets on mobile.
- Added a draggable floating lyrics bar with play/pause, next song,
  translation toggle and close controls. Double-click the bar to reset its
  position; the position is remembered.
- Foreign-language lyrics show the original line and Chinese translation
  together; translation can be turned off. Chinese songs show the lyric line
  with the next line as a preview.

## 1.12.8

- QR login polling now continues while the browser is backgrounded, so scanning
  with the phone app no longer silently stops login detection; expired QR codes
  are reported and polling stops.
- Polling requests no longer overlap, use a shorter timeout and pause work
  while the page or panel is hidden instead of being permanently stopped.
- Removed the page-wide MutationObserver that ran on every class/style change
  in SillyTavern.
- Frontend API calls now time out with a readable error instead of hanging.
- Lyric sync uses binary search, updates only the changed rows and keeps the
  active line centered; lyric rows share one delegated click handler.
- Fixed stale lyrics/messages when switching songs quickly, and bounded the
  lyric cache.

## 1.12.7

- Expanded duplicate-song detection to canonical title matching.
- Treats covers, acoustic/guitar versions, live versions, remasters, remixes,
  instrumentals and artist-prefixed `Artist - Song` titles as the same song.
- Prevented version variants from being passed to the character chooser.

## 1.12.6

- Removed decorative footer lines such as the preset's
  `✧ 愿如风有信，长与日俱中 ✧` marker from generated plugin text.
- Instructed plugin background generation not to imitate fixed signatures or
  closing markers found in chat context.
- Preserved ordinary text while removing only decorative sign-off segments at
  the end of generated content.

## 1.12.5

- Changed comment shortening to allow up to 20 additional characters when needed
  to finish the current sentence.
- Added punctuation-aware fallback so comments no longer collapse to a very
  short fragment when the next sentence ends just beyond the target length.

## 1.12.4

- Removed model-generated HTML, style attributes, entities and truncated markup
  from private messages and comments.
- Replaced raw character-count cuts with sentence-aware shortening so generated
  comments and messages do not end halfway through a sentence.
- Separated structured JSON generation from plain-text cleanup, preventing HTML
  removal from corrupting valid JSON responses.

## 1.12.3

- Applied reasoning cleanup at every user-visible boundary, including private
  message sending and resending, contact previews, chat history, comment
  rendering, generated reply logs and song recommendation results.
- Prevented old saved replies containing reasoning tags from being resent
  verbatim.

## 1.12.2

- Stripped `<thinking>`, `<analysis>`, `<reasoning>` and similar hidden blocks
  from every plugin background-generation result before parsing or truncation.
- Added handling for unclosed reasoning blocks and preset thinking comments.
- Prevented long reasoning blocks from filling or leaking into the 120-character
  song-comment limit.

## 1.12.1

- Made quiet-generation JSON parsing extract the first complete JSON object or
  array instead of failing when a model appends a second JSON value or prose.
- Replaced raw JSON syntax errors with a readable character-generation error.

## 1.12.0

- Converted the in-Tavern player to click-to-play song lists with compact
  play/pause, seek and time controls.
- Removed redundant playlist reload and selected-song play buttons.
- Made account switching immediate when the account selector changes.
- Added an optional OpenAI-compatible secondary AI API for playlist planning,
  auto-next selection, comments and private replies.
- Stored secondary API keys only in the backend config and automatically fell
  back to the SillyTavern main AI when a secondary request fails.

## 1.11.1

- Made target-playlist selection apply immediately when a playlist row is
  clicked.
- Removed the redundant “Use selected playlist” confirmation button.
- Removed the separate playlist-refresh button; the list still loads on plugin
  startup and after account changes.
- Shortened the add-to-playlist action label to reduce crowding on mobile.

## 1.11.0

- Added a persisted private-message option for including or excluding current
  song lyrics and translations. When disabled, lyric lookup is skipped.
- Added target-playlist duplicate prevention using both song IDs and normalized
  title/artist identity keys.
- Passed a bounded list of existing playlist songs to the character and
  explicitly prohibited selecting or commenting on those songs again.
- Added per-account session guards against publishing multiple comments for the
  same song.
- Combined playlist creation and initial track addition into one frontend
  request and removed the follow-up playlist refresh request.
- Reused lyric snippets returned by candidate search instead of issuing one
  extra lyric request per candidate.

## 1.10.0

- Added managed NeteaseCloudMusicApi installation and automatic process
  lifecycle.
- Starts the local API with SillyTavern, waits for readiness, reuses an existing
  external API and stops only plugin-owned processes on shutdown.
- Supports custom API project paths while defaulting to the bundled npm runtime.
- Exposes API management state to the frontend status line.

## 1.9.2

- Read the desktop client's actual `curPlaying` song before waiting for the
  potentially stale room play command.
- Kept native song polling active while the Listen Together tab is open and
  refreshed the room playlist when the current song changes.
- Replaced the Listen Together room-song selector with a filterable song list
  showing the current track.
- Added no-store requests to the native bridge to avoid stale client state.

## 1.9.1

- Added native-client current-song refresh with on-demand native service start
  and local reverse fallback.
- Changed “Refresh current song” into a one-shot action while automatic polling
  continues separately.
- Added four-second private-message polling and periodic contact refresh while
  the reply panel is open.
- Reworked the mobile layout with four-column tabs, two-column action grids,
  larger touch targets and bounded internal scrolling.

## 1.9.0

- Added a shared lyric extractor that reuses loaded LRC data or fetches lyrics
  and translations from NetEase by song ID.
- Included lyrics in song comments, Listen Together replies, standalone song
  messages, recommendation reasons, automatic next-song selection and music
  state tool responses.
- Required song evaluations to use lyric imagery or wording instead of relying
  only on the title and artist.

## 1.8.2

- Added a manual “resend last generated content” button for generated private
  messages that do not appear in NetEase.
- Preserved generated multi-paragraph or song-message content after a failed
  send so it can be retried without regenerating.
- Reused the selected NetEase contact and sent the original content unchanged.

## 1.8.1

- Changed song recommendation reasons to direct `{{char}}`-to-`{{user}}`
  short lines instead of third-person persona analysis.
- Required every generated recommendation to contain both “我” and “你” and
  limited it to 40 Chinese characters.
- Added a deterministic fallback that rewrites analytical or non-direct model
  output into a character-voice recommendation.

## 1.8.0

- Sent the “let the character talk about this song” result directly to the
  selected NetEase private-chat contact.
- Followed the active SillyTavern preset explicitly and removed the 6000
  character cap from character-bound world books.
- Limited private-chat reply segments to 60 Chinese characters, standalone
  song messages to 80 characters and song comments to one 120-character
  paragraph.
- Added generation token caps alongside hard post-generation character limits.

## 1.7.4

- Replaced unreliable back-to-back multi-message delivery with one NetEase
  private message containing all generated paragraphs separated by blank lines.
- Preserved line breaks in outgoing private messages instead of stripping them
  during backend sanitization.
- Kept generated paragraph statuses in the plugin while making the NetEase
  conversation and platform result a single delivered message.

## 1.7.3

- Queued multi-message character replies and added a 2.2-second delivery
  interval so NetEase does not merge consecutive private messages.
- Added per-message waiting, sent and failed states, while keeping successfully
  delivered messages in the local conversation.
- Continued later messages after an individual delivery failure and reports the
  final sent/failed counts.

## 1.7.2

- Replaced user-facing generic "character" labels throughout the extension
  copy with the live `{{char}}` name.
- Changed NetEase private-chat alignment so `{{char}}` appears on the left and
  `{{user}}` appears on the right.
- Refresh character-aware copy, bubbles, contact previews and reply logs after
  character card, chat or group changes.

## 1.7.1

- Mapped private messages sent by the active NetEase account to the current
  SillyTavern character instead of a hard-coded user label.
- Chat bubbles, contact previews, character-reply logs and generation prompts
  now use the live `{{char}}` name.
- Chat labels refresh automatically when switching character cards, chats or
  groups.

## 1.7.0

- Added NetEase private-message contact and conversation-history reading to
  the Listen Together character reply module.
- Decoded nested NetEase message payloads into readable text and displayed
  user/contact chat bubbles.
- Character replies now use the selected NetEase conversation, current song,
  world books and persona.
- Character replies can be generated and sent as one to three consecutive
  private messages.

## 1.6.1

- Replaced the manual Listen Together message form with a character-generated
  private-message reply.
- Character replies now use the current room or player song, the latest chat
  messages, the bound world books and the active character persona.
- Removed the recipient ID from the success message shown in the interface.

## 1.6.0

- Replaced the player playlist and track selectors with searchable playlist and
  track lists.
- Replaced the playlist-management target selector with the same browsable
  playlist list while preserving the hidden compatibility controls.
- Added playlist creator, track count, liked-list marker and selected-track
  states, with bounded internal scrolling on desktop and mobile.

## 1.5.1

- Stopped lyric progress updates from scrolling the SillyTavern page to the
  lyrics panel. Active-line highlighting and click-to-seek remain available.

## 1.5.0

- Included the active character's primary and additional world books in
  background song selection, comments, Listen Together narration and
  conversation-tool generation, with a 6000-character context limit.
- Simplified the player with a playlist/search source switch, inline source
  controls and one focused now-playing area.
- Collapsed comments, playback settings, room playlist, invitations and room
  messages into optional detail panels.
- Added a compact responsive visual refresh for desktop and mobile.

## 1.4.0

- Changed song comments to be generated and published in the character's voice.
- Added continuous queue playback and automatic next-song advancement.
- Added optional character-driven next-song selection.
- Added an opt-in SillyTavern function-tool toggle with tools for search,
  playback, room control, room additions, comments and state queries.
- Added manual previous/next controls and removed the manual comment editor.

## 1.3.0

- Added account playlist selection and track loading to the in-SillyTavern
  player.
- Added playlist-backed playback alongside song search.
- Added a persistent four-tab interface for Player, Listen Together, Playlist
  Management and Account.
- Added mobile two-column tab sizing and more compact sub-sections.
- Added playlist track and UI metadata regression checks.

## 1.2.0

- Added the official desktop client's live room playlist to the plugin.
- Added room song selection, add-to-room and play/previous/pause/next controls.
- Added song-comment reading and publishing.
- Added native service room playlist, add, play and control endpoints.
- Documented shared room playlist, song switching, comments and the
  participant requirement for synchronized playback.

## 1.1.0

- Added an in-SillyTavern music player with same-origin audio proxying and
  HTTP Range support.
- Added timed LRC lyric parsing, translation display, active-line tracking and
  click-to-seek behavior.
- Added song search and direct playback of the current Listen Together song.
- Added a Listen Together message box that sends through the official NetEase
  private-message endpoint to the configured room partner.
- Added backend tests for the new routes and synchronized desktop/mobile usage
  documentation.

## 1.0.1

- Create the server-side room through the configured NeteaseCloudMusicApi,
  then activate the returned `roomInfo` in the official desktop client.
- Replace the unstable Redux room-creation dispatch with the client's room
  activation method and invite-modal override.
- Correct stale-room cleanup to use `/api/listen/together/end/v2`.
- Wait for the desktop client's leave callback and reset the client when stale
  room state remains.
- Verified room creation, heartbeat, share URL, native invitation and close
  against the real Windows desktop client.

## 1.0.0

- Introduced a standalone SillyTavern plugin namespace: backend ID
  `netease-music-native`, frontend folder `netease-music-companion-native`,
  settings key `neteaseMusicCompanionNative` and DOM prefix `nmcnative`.
- Bundled `together-native/service.py`, a standard-library-only service for
  Windows and macOS client integration.
- Added native room creation, invitation, heartbeat inspection, current-song
  reading and room leave.
- Removed all third-party MCP downloads and stdio fallback paths.
- Added Bearer authentication, loopback-only CDP validation, account matching
  and remote HTTPS/private-network rules.
- Added migration from the original plugin while dropping obsolete external
  POC paths.
- Added GitHub Actions and automated service, security and migration tests.
