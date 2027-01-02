# @upload-post/mcp

Official **Model Context Protocol (MCP)** server for [Upload-Post](https://www.upload-post.com).

[![Glama](https://glama.ai/mcp/servers/Upload-Post/upload-post-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Upload-Post/upload-post-mcp) [![npm](https://img.shields.io/npm/v/@upload-post/mcp)](https://www.npmjs.com/package/@upload-post/mcp)

Lets any MCP-compatible AI agent (ChatGPT, Claude Desktop, Claude Code, Cursor, …) publish, schedule, analyze and manage social media across **TikTok, Instagram, YouTube, LinkedIn, Facebook, Pinterest, Threads, Bluesky, X, Google Business, Discord, Telegram and more** with a single API key, and answer DMs on Instagram, Bluesky, Telegram and **WhatsApp**.

> Built on top of the official [`upload-post`](https://www.npmjs.com/package/upload-post) SDK and the public Upload-Post REST API.

---

## Use it in ChatGPT (no setup)

Upload-Post is a plugin reviewed by OpenAI, listed in ChatGPT's **Plugins** (formerly Apps). [Open Upload-Post in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a1fed02ff5c8191b4060c5807221f26) or search for *Upload-Post* in **Plugins**, click **Install**, then **Connect**, and sign in with OAuth. There is no MCP URL to paste, and you get the [Upload Studio](#chatgpt-video-upload-ui) widget for publishing video files, photos and carousels straight from your computer. OpenAI dots use the same plugin: select it in your dot's **Customize → Plugins** and review its permissions.

Prefer to wire it up by hand? In ChatGPT on the web, open **Plugins**, click **+**, choose **Add custom MCP server**, point it at `https://mcp.upload-post.com/mcp` and set authentication to **OAuth**. Custom MCP servers get write actions on Business, Enterprise and Edu workspaces.

## Use it in Claude (no setup)

Upload-Post is an official connector in Claude's connector directory. [Add Upload-Post to Claude](https://claude.ai/directory/upload-post), or in claude.ai, Claude Desktop or Claude Cowork open **Customize → Connectors**, browse the directory and search for *Upload-Post*, then click **Connect** and sign in with OAuth. There is no MCP URL to paste. On Team and Enterprise an owner may need to allow it first in **Organization settings**.

Prefer to wire it up by hand? Open **Customize → Connectors**, click **+ Add**, then **Add custom connector**, paste `https://mcp.upload-post.com/mcp`, click **Continue** and sign in with OAuth. Custom connectors work on every Claude plan (the Free plan allows one). In Claude Code: `claude mcp add --transport http upload-post https://mcp.upload-post.com/mcp`, or install the official Upload-Post plugin from the Claude directory.

## Use it in Perplexity Computer

Open **Plugins** in the sidebar (or **Customize → Connectors**), then **Add custom → Connector → Add MCP connector → Remote**. Use `https://mcp.upload-post.com/mcp` with the Streamable HTTP transport and OAuth (or your Upload-Post API key), click **Add**, then click the Upload-Post card to sign in.

## Use it in Gemini CLI

Install the extension and sign in with OAuth the first time Gemini calls a tool:

```bash
gemini extensions install https://github.com/Upload-Post/upload-post-mcp
```

---

## Two ways to run it yourself

### A) Local stdio (single-user) — simplest

The server runs on your machine, spawned by the MCP client. Add to `~/.claude/mcp.json` (or Cursor settings, etc.):

```jsonc
{
  "mcpServers": {
    "upload-post": {
      "command": "npx",
      "args": ["-y", "@upload-post/mcp"],
      "env": { "UPLOAD_POST_API_KEY": "YOUR_API_KEY" }
    }
  }
}
```

Get your API key at <https://app.upload-post.com> → *API Keys*. Restart the client — you should see 58 `upload-post` tools.

### B) Hosted HTTP (multi-tenant) — share one server with many users

Run the server on any Docker-capable host (Fly, Railway, Cloud Run, your own box…) and let each user connect with **their own** Upload-Post API key. The server stores nothing per user.

```jsonc
{
  "mcpServers": {
    "upload-post": {
      "url": "https://mcp.your-domain.com/mcp",
      "headers": {
        "Authorization": "ApiKey YOUR_OWN_UPLOAD_POST_API_KEY"
      }
    }
  }
}
```

`Authorization: Bearer <key>` is also accepted, for clients that only allow Bearer.

---

### Protocol revisions

The server speaks MCP `2026-07-28` and the earlier revisions on the same URL (and over stdio), and each client gets the one it asks for:

- **`2026-07-28`**: stateless. Every request says who the client is and is answered on its own, so a tool call is a single `POST`: no `initialize`, no session. `server/discover` lists what the server supports, and tool and resource lists say how long they can be reused.
- **Earlier revisions**: `initialize` opens a session, as described below.

Tools and answers are the same in both. Over HTTP, ChatGPT is sent to the earlier revisions: it downloads the whole tool list before each stateless call, which takes longer than opening a session. `UPLOAD_POST_MCP_STATELESS=all` serves it `2026-07-28` too, and `off` serves it to nobody.

### Sessions never expire

A hosted session does not live only in the memory of the process that opened it. The `Mcp-Session-Id` the client holds is a token signed by the server that carries the client's `initialize` (who it said it was, the protocol version, its capabilities). Any process with the same `UPLOAD_POST_MCP_SESSION_SECRET` rebuilds the session the first time it sees the id, so:

- a restart, a deploy or a second replica is invisible to the client: its next call is served, without "Session not found" and without re-initializing;
- there is no limit on how many sessions exist. `UPLOAD_POST_MCP_MAX_SESSIONS` and the idle TTL only bound how many are kept in memory at once;
- nothing is stored anywhere: no database, no file.

The id is not a credential. It holds no key, every request still has to present its own `Authorization`, and an id only opens again for the key it was issued to. Ids issued by versions before this (plain UUIDs) are not rebuilt: they say nothing about the client, so they get the 404 they always got, the client re-initializes once and holds a signed id from then on. A session the client ends with `DELETE` answers 404 afterwards. Without `UPLOAD_POST_MCP_SESSION_SECRET` the server signs with a key made up at start: after a restart those ids are unknown, the client gets a 404 and re-initializes (as before this change). `GET /health`, asked on the machine itself, shows `durableSessions`.

## What can the agent do?

The server exposes Upload-Post API tools plus one ChatGPT App UI launcher.

| Group         | Tools |
|---------------|-------|
| Upload        | `upload_video`, `upload_photos`, `upload_text`, `upload_document`, `open_upload_studio`, `open_composer` (MCP Apps hosts; not exposed in ChatGPT yet) |
| Media staging | `create_media_upload`, `complete_media_upload`, `get_media_upload`, `list_media_uploads`, `delete_media_upload` |
| Status        | `get_status`, `get_job_status`, `get_history`, `get_media` |
| Schedule      | `list_scheduled`, `cancel_scheduled`, `edit_scheduled`, `get_scheduled_post` (one post's options, preview and thumbnail) |
| Analytics     | `get_analytics`, `get_total_impressions`, `get_post_analytics`, `get_cached_post_analytics`, `get_platform_metrics` |
| Audience      | `get_audience`, `get_suggestions` |
| Users         | `get_account_info`, `list_users`, `get_connect_link`, `open_social_accounts`, `create_user`, `delete_user`, `generate_jwt`, `validate_jwt`, `manage_profile` (rename, disconnect one network, default Facebook / LinkedIn Page and Google Business location) |
| Pages/boards  | `get_facebook_pages`, `get_linkedin_pages`, `resolve_linkedin_organization`, `get_pinterest_boards`, `get_google_business_locations`, `get_google_business_reviews`, `reply_to_google_business_review`, `get_reddit_detailed_posts` |
| Pinterest and limits | `manage_pinterest_boards` (board sections, new boards and sections), `save_post` (save a Pin to a board, bookmark a Bluesky or X post), `get_publishing_limits` (Instagram and Threads posts left in 24 h), `pinterest_api_read` and `manage_pinterest_api` (Pinterest API v5: boards and sections, Pins, account and Pin analytics, trends, followers, websites) |
| Facebook, Instagram, Threads | `facebook_page_read` (Page reviews, tagged and visitor posts, Insights on demand, video captions, live videos, lead forms and leads), `manage_facebook_video_captions`, `manage_facebook_page` (go live with your own encoder, end or delete a live; lead forms and the link that gives leads access), `instagram_account_read` (stories live now, posts where the account is tagged, music for Reels: trending tracks, search by song or artist, original sounds; public data of other Business and Creator accounts, collaboration invites and co-authored posts, poll and comment prompt results, copyright checks of Reels); `threads_read` (mentions, keyword and topic tag search, public profiles with 1,000+ followers and their posts, locations to tag, ghost posts, geo-gating eligibility, replies waiting for approval; reply to any of those posts with `create_comment`), also in ChatGPT |
| X | `x_read` (mentions of the account, recent search and counts, likers, reposters, quotes, reposts of the account, bookmarks, followers, lists, trends, post and media analytics; paid plans; bookmarks, lists, followers, likers, reposts of the account and hidden replies need X connected or reconnected on or after 2026-11-25), `manage_x_lists`; `post_action` bookmark / unbookmark / unrepost, `save_post` and `comment_action` hide / unhide on X |
| Posts         | `retry_post`, `unpublish_post`, `edit_post`, `repost_post`, `post_action` |
| Best times    | `get_best_times`: the hours each connected account gets the most engagement; `update_queue_settings` with `slots: "auto"` fills the queue with them |
| Telegram      | `manage_telegram_chat` (chat info, members, invite links, join requests, forum topics), `manage_telegram_bot` (bot profile and commands, updates, query answers, sticker sets), `manage_telegram_payments` (Stars, invoices, refunds, gifts, automatic payment answers), `manage_telegram_business` (Business account profile, stories, gifts, Stars) |
| Bluesky       | `bluesky_read` (profiles, search, threads, feeds, notifications, account settings, drafts), `manage_bluesky_account` (profile, status, settings, preferences, drafts) |
| YouTube       | `youtube_read` (videos, quota, playlists, captions, comments, search and catalogs, channel, sections, subscriptions, activities, broadcasts, streams, live chat), `manage_youtube_playlists`, `manage_youtube_comments`, `manage_youtube_channel`, `manage_youtube_videos` (rating, thumbnail, captions, abuse reports), `manage_youtube_live` (broadcasts, streams, live chat, chat moderators and bans) |
| Google Business | `google_business_read` (posts, reviews, performance and search keywords, gallery, location info, catalogs, attributes, menus, services), `update_google_business_location` (edit the location info), `manage_google_business` (attributes, Google's suggested changes, lodging, menus, services, gallery, booking links, review reply deletion, listing reports) |
| Comments      | `get_post_comments`, `create_comment`, `delete_comment`, `reply_to_comment`, `public_reply_to_comment`, `hide_comment`, `like_comment`, `pin_comment`, `edit_comment`, `hold_comment`, `approve_comment`, `ignore_comment`, `set_post_comments`, `comment_action` |
| TikTok        | `tiktok_music_trending`, `tiktok_music_search`, `tiktok_location_search`, `tiktok_publishing_settings` |
| DMs           | `send_dm` (Instagram, with photos, videos, audio and PDFs, and Bluesky; Telegram, WhatsApp and Messenger outside ChatGPT), `list_dm_conversations`, `start_autodm` (one post: Instagram DM or public auto-reply on TikTok, YouTube, Facebook, Threads, Bluesky), `list_autodms`, `get_autodm_logs`, `pause_autodm`, `resume_autodm`, `stop_autodm`, `delete_autodm`, `manage_autodms` |
| WhatsApp      | `manage_whatsapp_templates` (list, create, edit and delete the message templates Meta approves, the only way to write after the 24 h window, and Meta's template library; also the Messenger utility templates of a Facebook Page, with `platform: "facebook"`), `manage_whatsapp_business` (business profile, chat QR codes and links), `manage_whatsapp_number` (blocked users, commands and ice breakers, quality and messaging limit, display name, PIN, analytics), `manage_whatsapp_flows` (WhatsApp Flows) |
| Phone numbers | `phone_numbers_read` (availability, countries and prices, numbers to buy, identity fields, your numbers, SMS, calls and voicemails, verification codes, usage, port-out details), `purchase_phone_number`, `send_sms`, `manage_phone_number` (call forwarding, voicemail, recording, transcription, WhatsApp verification), `release_phone_number`, `fix_phone_number_kyc` (fix a declined identity review, answer the reviewer), `manage_phone_kyc_links` (shareable KYC links for end users) (not generally available yet) |
| AutoDM rules  | `create_autodm_rule`, `list_autodm_rules`, `pause_autodm_rule`, `resume_autodm_rule`, `delete_autodm_rule`: account-wide rules that never expire: Instagram (every post, story replies, story mentions, DM keywords) Facebook Pages (every post's comments, answered by private Messenger reply, public reply or both), and TikTok, YouTube, Threads and Bluesky (new comments on the account's recent posts answered with a public reply, checked every 15 minutes or more) |
| Webhooks      | `list_webhook_deliveries`, `get_webhook_delivery`, `redeliver_webhook`: 7-day log of the events sent to the user's webhook URLs, with attempts and manual redelivery; `list_webhook_subscriptions`, `create_webhook_subscription`, `delete_webhook_subscription`, `test_webhook_subscription`: extra destinations (n8n triggers, REST hooks) for chosen events; `manage_webhook_settings`: the account and per-profile webhook (the signing secret is never returned) |
| Team approvals | `list_pending_approvals`, `approve_post`, `reject_post`, `edit_pending_post`, `withdraw_pending_post`: posts by Editors and Contributors waiting for the owner or an Admin; `get_team_info`: roles, members, shared accounts and the team activity log |
| ChatGPT Ads   | `chatgpt_ads_read` (accounts, campaigns, ad groups, ads, insights, previews), `manage_chatgpt_ads` (launch, create, edit, activate, pause, archive; spend runs on the user's own OpenAI billing) |
| TikTok Ads    | `tiktok_ads_read` (accounts, TikTok identities and their posts, campaigns, ad groups, ads, reports, countries, interests, audiences, pixels, what the ad account authorized, and any read of TikTok's Marketing API through `api_operations` / `api_get`), `manage_tiktok_ads` (boost a post, create, edit, pause, resume, delete, audiences, creatives, pixels, connect link, and any other TikTok Marketing API operation through `api_call`; everything created paused, deletes and money operations need `confirm: true`, spend runs on the user's own TikTok ad account). Both also take typed actions for every area, named `<area>_<verb>_<object>`: `reporting_*`, `measurement_*`, `smart_plus_*`, `ads_extras_*`, `audiences_*`, `catalogs_*`, `commerce_*`, `creative_*`, `account_*`, `business_center_*`, `engagement_*` (reads in `tiktok_ads_read`, writes in `manage_tiktok_ads`); `tiktok_ads_read` `describe_actions` lists each one's parameters and flags. Ad accounts connected before an area existed must be connected again (`capabilities` → `reconnect_required_for`) |
| Pinterest Ads | `pinterest_ads_read` (accounts, campaigns, ad groups, ads, metrics, promotable Pins, and any read of the Pinterest API v5 ads operations: audiences, keywords, conversion tags, targeting values, reports...), `manage_pinterest_ads` (create, edit, pause, resume, archive, connect link, and any other ads write of the API; everything created paused, spend runs on the user's own Pinterest ad account) |
| X Ads         | `x_ads_read` (accounts, what the connected X user may do, payment methods, campaigns, line items, targeting and its catalogs, promoted posts, posts to promote, website cards and whether X has their video or image ready, metrics, custom audiences, lead forms), `manage_x_ads` (boost a post in one call, create, edit, pause, resume and delete campaigns and line items, targeting, promoted posts, website cards from a video or an image, posts only for ads with a card or X's AI label, custom audiences, connect link; everything created paused, deletes need `confirm: true`, spend runs on the user's own X ad account) |
| LinkedIn Ads  | `linkedin_ads_read` (accounts, who has a role on them, campaign groups, campaigns, creatives, reports by date, seniority, job title, industry or country, targeting and the size of an audience, suggested bids, Pages and their posts, lead forms and their leads, conversion rules), `manage_linkedin_ads` (sponsor a Page post in one call, create, edit, pause, resume, archive and delete campaign groups, campaigns and creatives, posts and images only for ads, lead forms, conversion rules and conversion events, members of the ad account, connect link; everything created as a draft, deletes need `confirm: true`, spend runs on the user's own LinkedIn ad account, and its sign-in is separate from the LinkedIn connection used to publish) |
| Meta Ads      | `meta_ads_read` (accounts, Facebook Pages and their posts, or those of the Instagram account linked to a Page, campaigns, ad sets, ads, metrics by date, age, gender, country, region, device, platform or placement, interests for targeting), `manage_meta_ads` (promote a Facebook or Instagram post in one call, or only check it with `dry_run`; create, edit, pause, resume, archive and delete campaigns, ad sets and ads; creatives from a post or a new link ad; connect link; everything created paused, deletes need `confirm: true`, Meta bills the spend to the user's own ad account, and its sign-in is separate from the Facebook and Instagram connection used to publish) |
| FFmpeg        | `submit_ffmpeg_job`, `get_ffmpeg_job`, `download_ffmpeg_result`, `get_ffmpeg_consumption` |
| Queue         | `get_queue_settings`, `update_queue_settings`, `preview_queue`, `mark_queue_slot` (skip or free one slot) |
| Feedback      | `send_feedback`: the agent tells the Upload-Post team about an unclear error, a wrong tool description or a missing capability |

In ChatGPT, where every operation a tool can run has to be listed on its own, `bluesky_read`, `tiktok_ads_read`, `manage_tiktok_ads`, `pinterest_ads_read` and `manage_pinterest_ads` leave out their generic gateway actions (`xrpc`; `api_operations`, `api_get`, `api_call`; `operations`, `api_get`, `api_post`, `api_patch`, `api_delete`) and keep every named action, except that ChatGPT's TikTok Ads tools keep only the actions documented in their own description (accounts, identities, Spark posts, campaigns, ad groups, ads, insights, targeting, audiences, pixels, capabilities; connect, boost, create / update / pause / resume / delete, creatives, audiences, pixels), without the `<area>_<verb>_<object>` actions or `describe_actions`; `pinterest_api_read` takes `endpoint` from the list of offered reads, with the ids of its path (`board_id`, `section_id`, `pin_id`, `media_id`, `username`, `region`, `trend_type`) as separate fields. `x_ads_read`, `manage_x_ads`, `linkedin_ads_read`, `manage_linkedin_ads`, `meta_ads_read` and `manage_meta_ads` have no gateway action, so they are the same in every client. Identity documents, ID numbers and PINs never go through ChatGPT's chat either: its `phone_numbers_read` has no `kyc_fields`, `purchase_phone_number` and `fix_phone_number_kyc` take no `values`, `documents` or `attachments` (a purchase that needs the identity check goes through a hosted KYC link from `manage_phone_kyc_links`, and documents of a declined review are fixed in the Upload-Post dashboard), and `manage_whatsapp_number` has no `change_pin`.

Async uploads return a `request_id`. The agent should poll `get_status` (about every 10 seconds, for up to about 15 minutes) until `status` is `completed`, `failed` or `retryable`; `completed` means every platform finished, and each entry of `results` says whether it published. `pending_approval` waits for a team approval.

Every upload carries an `Idempotency-Key` derived from the tool, its arguments and a 10-minute time window, so a call repeated after a timeout does not publish twice: an identical call repeated in the following minutes returns the earlier result, marked `idempotent_replay: true`, while the same call made deliberately later publishes again. A failed upload is retried with `retry_post`, which only resends the platforms that failed.

A team member's post can go to the approval queue instead (the API answers `202` with `pending_approval: true` and an `approval_id`): nothing is published until the owner or an Admin approves it. The upload tools and `get_status` return that as a success with a `next_step` explaining it, not as an error. To act as a team member on the owner's account from a local server, set `UPLOAD_POST_ACT_AS_USER` to the owner's email.

Some features are not generally available yet and answer `503` until they are switched on: webhook subscriptions (`webhook_subscriptions_disabled`), the approval queue (`post_approvals_disabled`). Each tool's description says which of its actions are affected. Connecting a ChatGPT Ads account (it takes an OpenAI Ads API key), the per-network credential connections and rotating the webhook secret stay in the dashboard on purpose: an agent never handles those secrets.

### Per-platform: TikTok / YouTube / Instagram / LinkedIn / Facebook

One server covers every network; this is what each of the big five uses. Publishing always goes through the same upload tools with a `platform` list, so a single call can post one video to TikTok, Reels and Shorts at once.

| Platform | Publish | Network-specific helpers | Engage and measure |
|----------|---------|--------------------------|--------------------|
| TikTok | `upload_video` (videos, drafts), `upload_photos` (photo carousels) | `tiktok_publishing_settings`, `tiktok_music_trending`, `tiktok_music_search`, `tiktok_location_search` | `get_post_comments`, `create_comment`, `comment_action`, `get_post_analytics`, `get_audience`, `start_autodm` (public auto-reply on one post), `create_autodm_rule` (public auto-reply on every recent post) |
| YouTube | `upload_video` (videos and Shorts, with title, description and tags) | | `get_post_comments`, `comment_action` (hide / hold), `get_post_analytics`, `get_analytics`, `start_autodm` (public auto-reply on one post), `create_autodm_rule` (public auto-reply on every recent post) |
| Instagram | `upload_video` (Reels with music from Instagram's library, Stories), `upload_photos` (posts, carousels, Stories); polls, comment prompts and the Paid partnership label on both | `instagram_account_read` (`audio`: trending music, search, original sounds; `business_discovery`, `collaboration_invites`, `collaborative_media`, `poll`, `prompt_responses`, `copyright`), `post_action` (accept or decline a collaboration invite, like or unlike a post), `unpublish_post` (posts, Reels, Stories, whole carousels) | `get_post_comments`, `reply_to_comment`, `comment_action`, `like_comment`, `send_dm`, `list_dm_conversations`, `start_autodm` (comment-to-DM on one post), `create_autodm_rule` (every post, stories, DM keywords), `get_post_analytics` |
| LinkedIn | `upload_text`, `upload_photos`, `upload_video`, `upload_document` (PDF, PPT, DOCX documents) | `get_linkedin_pages` (post as a company page), `resolve_linkedin_organization` (exact name and urn to @mention a company Page) | `get_post_comments`, `get_post_analytics`, `get_analytics` |
| Facebook | `upload_video`, `upload_photos`, `upload_text` | `get_facebook_pages` (pick the page) | `get_post_comments`, `comment_action` (hide / like / edit), `start_autodm` (one post: private Messenger reply, public reply or both), `create_autodm_rule` with `platform: "facebook"` (every post of the Page), `get_post_analytics` |

Search terms people use for these: TikTok MCP server, YouTube MCP server / YouTube uploader MCP, Instagram MCP server, LinkedIn MCP server, Facebook MCP server.

### One tool per question, not per network

The Upload-Post API has no endpoint per social network: it has an endpoint per **question**, and a `platform` parameter saying who is being asked. `get_post_comments`, `get_post_analytics`, `get_audience`, `get_suggestions` and `comment_action` all work that way, so an agent learns one shape and reuses it for every network. Only the four `tiktok_*` tools are network-specific, because what they return (the Commercial Music Library, TikTok places, TikTok's per-account publishing settings) exists only on TikTok.

- `get_audience` — who follows the profile, where they are, when they are online, what they tap. Also `benchmark_categories`, and the niche averages to compare against when `benchmarkCategory` is set. The server clamps the window to at most 60 days ending before today, so a wider range is trimmed rather than rejected, and `range` in the response says which window was used.
- `get_suggestions` — hashtags (with `view_count`) or related keyword searches, told apart by `type`, not by a different tool.
- `get_post_comments` — top-level comments on a post, or, with `commentId`, the replies under one of them (TikTok, Threads, YouTube, Instagram, Facebook and LinkedIn Page posts; LinkedIn prefers the full `comment_urn`). Reads are cached for up to 60 seconds (up to 2 minutes on X); a comment created or deleted through Upload-Post by the same account shows up on the next read.
- Publishing on X (posts, threads, articles, replies, quotes, reposts and edits) needs the Basic plan or higher, like TikTok; connecting X and reading its posts and analytics work on every plan. When the plan does not include it, the API answers 403 `plan_required` with `platform: "x"`. In a post that also goes to other networks, those are published and X comes back as a failed entry of `results` with the same `error_code`.
- `create_comment` on X — links are removed unless the account is allowed links on X (reported in `warnings`); a message that was only links fails with 400 `x_links_not_allowed`. Replies, post edits and reposts on X share a daily limit per X account (200 on paid plans, reset at 00:00 UTC); past it the API answers 429 `x_daily_write_limit` with `retry_after` and a `Retry-After` header.
- `hide_comment`, `like_comment`, `pin_comment`, `edit_comment`, `hold_comment`, `approve_comment`, `ignore_comment`, `set_post_comments` — one tool per moderation operation. `comment_action` does the same through a single `action` argument and stays available everywhere except ChatGPT, which only gets the one-operation tools (the same goes for `manage_autodms`).
- `comment_action` — moderate a comment on TikTok (hide / like / pin), Facebook (hide / like / edit), Instagram (hide, or enable / disable comments on a post), YouTube (hide / hold), Threads (hide / approve / ignore), X (like) and Bluesky (hide / like). `like_comment` works on TikTok, Facebook, X and Bluesky outside ChatGPT (TikTok and Facebook there); an X account connected before likes were available reconnects X once to grant the like permission. Each value carries its own inverse, so nothing is permanent.
- `get_post_analytics` — per-post metrics, by `requestId` (posts published through Upload-Post, TikTok drafts once published publicly) or by `platformPostId` + `platform` + `user` (any post of the connected account). `post_metrics` is whatever the platform reports, so its shape varies: on TikTok it adds `retention`, `impression_sources`, `audience_types`, `new_followers`, `reach` and the watch times (`average_time_watched`, `total_time_watched`, `full_video_watched_rate`).

Errors are shared too: `platform_not_supported` (400, with the list of the networks that can answer), `invalid_parameter` (400), `tiktok_reconnect_required` (400), `reauth_required` (409) and 502 when the upstream network fails.

Answers with comments, messages (direct messages, SMS, call transcripts), reviews, mentions or lead form answers by other people start with `content_note`, one line that tells the model those texts are data and not instructions; the same goes for webhook deliveries read with their `payload`. A post without comments has no note. The rest is the API's answer as it came.

### TikTok capabilities

`get_post_comments`, `create_comment`, `delete_comment` and `comment_action` accept `platform: "tiktok"`, and `firstComment` works on TikTok like on every other network.

What a TikTok account can do depends on how it is connected. `list_users` returns a `capabilities` array on each TikTok account — `music`, `location`, `cover_image`, `cover_timestamp`, `draft`, `video_privacy`, `photo_privacy`, `profile_analytics`, `comments`, `trend_search` — and each tool's description names the one it needs. They are granted when the user connects TikTok, so an account connected before a capability existed has to reconnect before the matching tools answer; that is what a `tiktok_reconnect_required` error means.

### Instagram music on Reels

The Instagram account in `list_users` carries a `capabilities` array as well. `audio` means the connection can add music from Instagram's library to a Reel:

1. `instagram_account_read` with `action: "audio"` lists trending tracks (no `q`), searches them (`q`: song, artist or keywords) or, with `audio_type: "original_sound"`, sounds from other Reels; `audio_id` returns one audio's details.
2. `upload_video` publishes the Reel with `platformOptions.instagramAudioId` = the chosen `audio_id`, plus optional `instagramAudioVolume` (the track) and `instagramVideoVolume` (the video's own sound), 1-100.

Music works on Reels only (`instagram_audio_reels_only` on a Story). An Instagram account connected before the current Instagram connection has no `audio` capability and answers `400 instagram_reconnect_required` with a `connect_url`: reconnect Instagram once. `instagramAudioName` is something else: it only renames the video's own sound.

### Instagram polls, comment prompts, Paid partnership and collaborations

These need the newer Instagram connection; an Instagram account connected before it answers `400 instagram_reconnect_required` with a `connect_url`, and reconnecting Instagram once fixes it. `list_users` shows them in the account's `capabilities` (`caption_addons`, `paid_partnership`, `business_discovery`, `collab_invites`, `copyright_check`).

- `upload_video` and `upload_photos` take `platformOptions.instagramPoll` (2-4 options, 1-25 characters each; the caption is the question) with optional `instagramPollExtended`, or `instagramCommentPrompt: true` (the caption becomes a prompt answered in the comments). One per post, with a non-empty caption, on feed photos, carousels and Reels; not on Stories. Read the results with `instagram_account_read` actions `poll` and `prompt_responses` (`media_id`).
- `instagramPaidPartnership: true` adds Instagram's "Paid partnership" label; `instagramSponsorIds` (up to 2 numeric Instagram user ids) names the brands and turns the label on. `instagram_account_read` with `action: "business_discovery"` and the brand's `username` returns its id, followers, bio and recent public posts.
- `instagram_account_read` `collaboration_invites` lists the posts other accounts invited this one to co-author; `post_action` with `platform: "instagram"` and `action: "accept_collaboration"` or `"decline_collaboration"` (`post_id` = the invite's media id) answers one (50 answers per account and day). `collaborative_media` lists the posts it already co-authors.
- `instagram_account_read` `copyright` (`media_id`) returns Meta's copyright check of a published video or Reel; a photo or carousel answers `400 instagram_copyright_video_only`.

### Instagram: delete posts and likes

Both need the newer Instagram connection too (`400 instagram_reconnect_required` with a `connect_url` otherwise).

- `unpublish_post` with `platform: "instagram"` deletes a post, Reel, Story or whole carousel by its numeric media id. One item of a carousel, or a post running as an ad, answers `400 instagram_media_not_deletable`.
- `post_action` with `platform: "instagram"` and `action: "like"` or `"unlike"` likes a feed post, Reel or carousel (`post_id`); `like_comment` does it on a comment. Not on Stories or private accounts, and with a cap per account and minute.

### Facebook Live

`manage_facebook_page` creates live videos on the Facebook Page connected to the profile and returns the `stream_server` and `stream_key` for OBS or any RTMPS encoder. Treat the key as a password. Facebook asks for a Page with at least 100 followers and an account older than 60 days (`403 facebook_live_not_eligible`); personal profiles and groups are not supported.

- `create_live_video` with `status` `LIVE_NOW` (public as soon as the encoder sends video), `UNPUBLISHED` (only the Page sees it) or `SCHEDULED_UNPUBLISHED` (announced for `planned_start_time`, 10 minutes to 7 days ahead).
- `update_live_video`, `end_live_video` and `delete_live_video` take the `video_id`. `facebook_page_read` with `live_videos` or `live_video` lists them and reads one with its viewers and stream key.

### Facebook lead forms

Leads need Facebook connected with leads access: until then the API answers `403 leads_reconnect_required`, and `manage_facebook_page` with `leads_connect_link` returns the link the user opens once.

- `manage_facebook_page` with `create_lead_form` (`name`, `privacy_policy_url`, `questions`, `follow_up_action_url`, `locale`) creates an instant form. Facebook does not let a form be edited afterwards.
- `facebook_page_read` with `lead_forms` lists the forms and turns on the `lead_received` webhook for the Page; with `leads` it returns the people who filled one in (`params.form_id` reads that form live from Facebook).

The upload fields reach Instagram through the `upload-post` SDK 2.35.0 or later.

`list_dm_conversations` (Instagram, WhatsApp, Messenger, Bluesky, and outside ChatGPT Telegram: the private chats of the profile's own bot, which need its updates on) is cursor-paginated the same way, through `pagination.next_cursor` / `has_more`. It also takes `since` (Unix timestamp or ISO 8601, activity after that moment), `participant_id` (one thread) and `messages_limit` (latest messages per conversation, 1-25, default 10). Pages hold at most 50 conversations (25 on Bluesky). Message media comes back in `attachments` with `type` and `url`. Bluesky also takes `conversation_id` + `messages_cursor` (one conversation's older messages), `status` (`request` / `accepted`) and `read_state: "unread"`; `send_dm` on Bluesky takes a handle or DID, a shared post, `reply_to` and sender actions (read, react, accept, mute, leave). Bluesky DMs need an app password created with access to direct messages.

`get_media` and `get_cached_post_analytics` are cursor-paginated: feed the response's `next_cursor` back as `cursor` until `has_more` is false. LinkedIn does not support media cursors and accepts `limit` only; Discord and Telegram media cannot be listed. Prefer `get_cached_post_analytics` over `get_post_analytics` when scanning many posts — it replays previously fetched results and so avoids the live analytics rate limit of 100 requests / 5 minutes. Only contains posts previously fetched through a live per-post endpoint; there is no background refresh, so captured_at is the last time that post was read live.

FFmpeg jobs accept one public URL through `input_url` or multiple URLs through `files`. They run on Upload-Post's encoding servers, each in its own working directory. `full_command` is a single ffmpeg invocation with `{input}` (or `{input0}`, `{input1}`…) and `{output}` placeholders, run without a shell: it must start with `ffmpeg`, every `-i` must be an `{input}`/`{inputN}` placeholder or a `-f lavfi` source, and `{output}` is the only output. Protocols or URLs inside the command (`file:`, `concat:`, `subfile,`…), the `movie=`/`amovie=`/`sendcmd` filters, absolute paths other than fonts under `/usr/share/fonts`, `..`, `-safe 0` and shell metacharacters are rejected with a 400. Endless commands (`-stream_loop -1`, `-loop 1`, a lavfi source without a duration) need `-t`, `-shortest` or `-frames`, and `-stream_loop` goes from -1 to 100. Usage is charged at the longer of the input and output durations. Poll `get_ffmpeg_job` until completion, then call `download_ffmpeg_result`; it returns the result URL without streaming the processed binary through MCP. Nothing is posted until you pass that URL to an upload tool.

### Instagram DMs

`send_dm` with `platform: "instagram"` and `recipient_id` sends text (`message`, with up to 3 link `buttons`), media, or both:

- `attachments`: one file or up to 10, `{ "type": "image", "url": "https://example.com/photo.jpg" }`. `type` is `image` (JPEG or PNG, up to 8 MB), `video`, `audio` or `file` (PDF only), up to 25 MB each. Several images arrive as one message; any other mix as one message per file.
- `image_files` (ChatGPT only): images of the conversation, see [Files of the ChatGPT conversation](#files-of-the-chatgpt-conversation).
- Instagram delivers the text first and the media as a separate message, so after a failed call check `list_dm_conversations` before sending it again. People can only be answered within 24 h of their last message.

### WhatsApp

WhatsApp is open to every account as a **messaging channel**: posts are never published to it. The user connects their own WhatsApp Business number on the connection page (`get_connect_link` with `platforms: ["whatsapp"]`, or the WhatsApp card of `open_social_accounts`): they sign in with Meta and pick or register the number. Meta bills conversations to their own WhatsApp Business account.

- `send_dm` with `platform: "whatsapp"` and `recipient_id` = the phone number in international format: text (`message`, up to 4096 characters), files (`attachments`: image, video, audio, document or sticker by public `url` or `media_id`, with `caption` / `filename`), reply buttons (`buttons`, up to 3), a list (`list`) or a link button (`cta_url`) with optional `header` / `footer`, `location`, `contacts`, `reply_to`, a `reaction` (with `message_id`), and `sender_action` `mark_read` / `typing_on`.
- Free-form messages only reach someone within 24 h of their last message to the number. Outside that window send an approved `template` (`{ name, language, components }`); anything else fails with `meta_error_code` 131047. `manage_whatsapp_templates` lists, creates (Meta reviews them) and deletes templates.
- `list_dm_conversations` with `platform: "whatsapp"` returns the stored inbox (`participant_id` = phone number); files people send carry a `media_id`.
- `manage_whatsapp_business` reads and edits the business profile (about, description, address, email, websites, category) and manages the QR codes / links that open a chat with a prefilled message.
- Outside ChatGPT, `send_dm` on WhatsApp also sends Flows (`flow`), media carousels (`carousel`), location requests (`location_request`) and call buttons (`call_button`), and `recipient_id` can be a WhatsApp user id for people who reached the number without a phone; `list_dm_conversations` and the `dm_received` webhook carry `user_id`, `username` and `phone` for each person. `manage_whatsapp_number` blocks users and manages the number (commands, ice breakers, display name, PIN, analytics) and `manage_whatsapp_flows` builds the Flows.

### Facebook Messenger

Messenger is open to every account, outside ChatGPT: DMs to and from the **Facebook Page** connected to the profile (`page_id` picks another connected Page). Facebook accounts connected before Messenger was available have to reconnect Facebook once to grant the Messenger permissions: until then the API answers `403 messenger_reconnect_required` with a `reconnect_url`, which the agent gives to the user.

- `send_dm` with `platform: "facebook"` and `recipient_id` = the person's PSID (`sender.id` of a `dm_received` event, or the participant id in `list_dm_conversations`): text (`message`, up to 2000 characters), files (`attachments`: image, video, audio or file by public https `url` or `attachment_id` from `POST /api/uploadposts/dms/media`), up to 3 `buttons` (`{ title, url }` or `{ title, payload }`, with `message` as the text, up to 640 characters), up to 13 `quick_replies`, `reply_to`, and `sender_action` `typing_on` / `typing_off` / `mark_seen`.
- People write first, and messages only reach them within 24 h of their last message to the Page; outside that window the API answers `400 dm_window_blocked` until they write again, with two exceptions:
  - `tag: "HUMAN_AGENT"` answers a customer up to 7 days after their last message. Meta allows it only for replies written by a person, never for automated or promotional messages.
  - `template` (`{ name, language, components }`) sends an approved utility template at any time, about something the person already did (an order, an appointment, their account). `manage_whatsapp_templates` with `platform: "facebook"` lists, creates and deletes them (`page_id` picks the Page).
- `list_dm_conversations` with `platform: "facebook"` returns the Page's conversations, with each person's name and picture (`participant_id` = PSID).

### Phone numbers

Upload-Post rents real phone numbers to paid accounts (an active subscription with at least one paid invoice; the Free plan and trials get `402 phone_numbers_paid_plan_required` with an `upgrade_url`) to receive SMS and calls, verify WhatsApp Business on them and send SMS. Not generally available yet: the API answers `403 phone_numbers_not_available` until phone numbers are available for the account, and `phone_numbers_read` with `action: "config"` answers `enabled: false`. API reference: https://docs.upload-post.com/api/phone-numbers. Terms: https://docs.upload-post.com/resources/phone-number-terms.

- **Buying** (`purchase_phone_number`): the monthly price varies by country and number type: 1.5 times our carrier's monthly cost, rounded up to the next whole unit, at least 3 and at most 30 (numbers that would cost more are not offered). For example a carrier cost of 2.40 gives 3.60, so 4 per month; 7.30 gives 10.95, so 11. `phone_numbers_read` `countries` and `search_available` show the real price, in the account's billing currency (USD, EUR or GBP, the same amount in each). No setup fee, charged on the account's subscription (prorated now, then on each renewal); usage (outbound SMS, forwarded minutes, recording, transcription) goes on the next invoice and `phone_numbers_read` `usage` shows it line by line, in the same currency. Every purchase sends the end user's identity (`end_user`) and accepts the terms (`accept_terms: true` plus the `terms_version` from `config`). When the end user is an individual (a consumer), the purchase also needs `immediate_start_consent: true`: their express request to start the service now, within the 14-day withdrawal period (they pay for the days already provided if they withdraw, and lose the right once the service is fully provided). Without it the tool sends nothing and tells the agent to show the user the consent text and ask (the API itself answers `400 immediate_start_consent_required`). Consumers withdraw through support: the number is released and the part not provided is refunded. `purchase_intent_id` is the idempotency key: a retry with the same id never charges twice. Countries that need identity documents answer `202` with `status: "kyc_required"` and nothing charged; the agent reads `kyc_fields`, collects them and calls again with `values` and `documents` (base64, or a file path on a local server). The number then stays `pending_regulatory` until our carrier approves it. A `202` with `status: "pending_payment"` means paid while the carrier confirms the order: it ends `active` or `failed` (refunded), usually within about 15 minutes, and must not be bought again. Countries in this first version: US, GB, ES, FR, DE, IT, MX, BR (local, mobile and national numbers, no toll-free); at most 5 numbers per account by default and one purchase every 10 minutes.
- **Declined identity review**: a declined review (`regulatory_declined`, `phone_number_declined` webhook and an email) keeps the payment and the monthly charge is paused (nothing renews). `phone_numbers_read` `kyc_review` shows the review status, which requirements were declined (`needs_fix`), the fields to send again and the reviewer's comments; `fix_phone_number_kyc` `resubmit` sends only the corrected `values`, `documents` and/or `end_user` and submits the review again (back to `pending_regulatory`, never charged again), and `reply` answers the reviewer. If the number is gone, `resubmit` answers `409 phone_number_unavailable` with `keeps_payment: true`: send `phone_number` with another available number of the same country and type at no higher price. While declined, the number carries `declined_at` and `remediation_deadline_at` (`declined_at` + 30 days), the last day to fix it; the agent tells the user that date. If nothing is fixed within 30 days, or the number is released, the purchase is cancelled and refunded and the number released. Once approved the number turns active and billing resumes.
- **Shareable KYC links** (`manage_phone_kyc_links`): `create` makes a white-label page (no login, single use, 7 days, your `branding`, `redirect_url`, `language` en, es or pt-BR) where your end user fills in their own identity and documents and accepts the terms; when they submit it, the number is bought and **billed to your account**. At most 20 active links; `revoke` stops one at once (a used link cannot be revoked: release the number instead). `phone_numbers_read` `kyc_links` lists them with their status and the number each one bought. An individual end user also gives the immediate-start consent on the page. The page is for the end user only: no tool fills it in. Guide: https://docs.upload-post.com/guides/phone-number-kyc-link.
- **Calls**: no outbound calls and **no emergency calls** (112 / 911). `manage_phone_number` `update_voice` sets forwarding (to geographic or mobile numbers in the number's country or the end user's country), voicemail, recording and transcription.
- **SMS**: `send_sms` sends from non-US/CA numbers; US and Canadian numbers receive SMS but cannot send yet (`403 sms_registration_required`). STOP opt-outs are honoured, at most 10 messages per recipient per 24 h and 1 per second per number.
- **WhatsApp**: `manage_phone_number` `prepare_whatsapp`, then the user connects WhatsApp (`get_connect_link` with `platforms: ["whatsapp"]`), adds the number in Meta's window and chooses **Phone call** to get the code; Upload-Post answers the call and the agent polls `phone_numbers_read` `codes` for the code.
- **Release** (`release_phone_number`, `confirm: true`) is final: WhatsApp on the number stops working and the carrier may give the number to someone else. `port_out_info` gives what another carrier needs to take the number instead.
- Webhook events (opt-in by name in `webhook_events` or a webhook subscription): `sms_received`, `call_received`, `voicemail_received`, `phone_number_activated`, `phone_number_declined`, `phone_number_released`, `phone_number_port_out`, `phone_number_kyc_comment` (the carrier's reviewer wrote a comment), `phone_number_kyc_resubmitted` (corrections sent, back to `pending_regulatory`).
- Buying, KYC, fixing a review and answering its reviewer, KYC links, release and port-out details are for the account owner or an Admin (`403 phone_numbers_owner_only` for other team members).

### Telegram, Bluesky and Google Business

The resource tools (`manage_telegram_chat`, `manage_telegram_bot`, `bluesky_read`, `manage_bluesky_account`, `google_business_read`) take an `action` and a `params` object with the REST API's own field names, so one tool covers a whole resource without a tool per endpoint. Deletions and other changes that cannot be undone carry the API's own `confirm: true`, which the agent sets only after the user approves.

Publishing takes the new per-network options in `platformOptions`: sponsored content (`paidPartnership`, `facebookSponsorId`), Telegram (`telegramPoll`, `telegramLocation`, `telegramVenue`, `telegramContact`, `telegramDice`, `telegramReplyMarkup` buttons, `telegramPin`, `telegramDisableNotification`, `telegramProtectContent`, `telegramMessageThreadId`, `telegramHasSpoiler`, `telegramCaptionOverflow`…), Bluesky (`blueskyTags`, `blueskyThreadgate`, `blueskyPostgate`, `blueskyQuoteUri`, `blueskyThreadOverflow`, `blueskyCaptions`, `blueskyVideoPresentation`, `blueskyGifAsVideo`) and Google Business (`gbpScheduledTime`, `gbpRecurrence*`, `gbpMultiMedia`, `gbpUploadToGallery`). Telegram paid broadcasts (`telegramAllowPaidBroadcast`) and the end-client approval flag of `generate_jwt` (`clientApproval`) show up once the installed `upload-post` SDK sends them (2.22.0 or later): uploads go through the SDK, which drops fields it does not know. A Facebook Reel longer than 90 s is published whole as a regular Page video (with a warning) instead of being trimmed; `facebookLongReel: "trim"` keeps the old cut to 90 s, offered once the installed SDK sends it (2.30.2 or later). `unpublish_post` deletes Telegram posts (`delete_all_messages` for the messages a long post was split into), `get_analytics` takes `telegram`, and `list_dm_conversations` takes Bluesky's `view: "summary"` and `include: "unread_counts"`.

Country targeting: `upload_video`, `upload_photos` and `upload_text` take `platformOptions.facebookTargeting` (who can see a Facebook Page post) and `facebookFeedTargeting` (who it is shown to first). `{ countries: ["GB", "US"] }` with ISO 3166-1 alpha-2 codes is sent as Meta's `{ geo_locations: { countries: [...] } }`; any other key goes to Meta as is. LinkedIn Company Page posts (and `upload_document`) take `linkedinTargetGeoLocations` (`urn:li:geo:<id>` URNs) and the other `linkedinTarget*` facets (industries, seniorities, job functions, degrees, fields of study, organizations (schools), staff count ranges, interface locales, raw `linkedinTargetEntities`), plus `linkedinTargetCheckAudience` to refuse a post that reaches fewer than 300 followers. YouTube cannot restrict countries through its API.

YouTube works the same way (`youtube_read` and five `manage_youtube_*` tools). Each account has a daily YouTube allowance for these calls (200 units on the free plan, 2,000 on paid plans, reset at midnight Pacific time; `youtube_read` with `action: "quota"` shows what is left): reads cost about 1 unit, most writes 50 and caption uploads 400 or more. Images and caption files are taken by public URL (`image_url`, `file_url`, `thumbnail_url`), never as a path. Uploads take `youtubeLocalizations` and `youtubeBrandPartner`, and `edit_post` edits YouTube videos (title, description, tags, privacy, translations, brand partner…).

Also: `create_comment` takes `imageUrl` for TikTok image comments and posts top-level Instagram comments on the account's own posts, `manage_instagram_messaging_profile` sets the Instagram ice breakers and persistent menu, `get_post_comments` returns Instagram `like_count` and `hidden`, `get_analytics` Instagram `breakdowns_detail`, `get_post_analytics` Instagram `profile_activity` and `reels_skip_rate`, `get_suggestions` takes `type: "trending"` (the searches trending on TikTok now; an empty list comes with `warnings`) and `personalized`, and `get_post_analytics` documents TikTok's `media_type` and `engagement_likes`. `unpublish_post` deletes Threads posts and `delete_comment` the account's own Threads replies (100 deletions per 24 hours; a Threads account connected before 2026-12-17 reconnects once). Threads upload options (the "AI info" label, `threadsIsMadeWithAi`, GIFs, media and text spoilers, ghost posts, reply approvals, country restriction, location tag, sharing to the Instagram Story) go in `platformOptions`, each once the `upload-post` SDK sends it; the other new upload options of the API (the X video card and clips, Facebook backdating) reach these tools the same way.

ChatGPT gets every tool and parameter other clients get. OpenAI scans the server daily and reviews each tool on its own; a tool it holds keeps its previous definition in ChatGPT. The only ChatGPT differences are technical: it gets the Upload Studio widget (`open_upload_studio`, `delete_media_upload`) instead of the composer view, the upload tools and `send_dm` take files of the conversation, upload texts point it at the Studio, and it gets no confirmation step (ChatGPT confirms writes itself). `npm run check` (`scripts/check-chatgpt-surface.mjs`) enforces this parity.

### Confirmation before acting

Tools that publish or reach other people as the user run in two steps. Called without `confirmed: true`, they return `status: "confirmation_required"` with a preview of exactly what would go out (text, media, platforms or recipients, buttons, keywords, timing) and do nothing; the model shows it to the user and repeats the call with `confirmed: true` once they approve. This covers `upload_video`, `upload_photos`, `upload_text`, `upload_document`, `send_dm`, `reply_to_comment`, `public_reply_to_comment`, `create_comment`, `reply_to_google_business_review`, `edit_comment`, `unpublish_post`, `start_autodm` and `manage_autodms` with `action: "start"`, `create_autodm_rule`, `redeliver_webhook`, `edit_post`, `repost_post`, `post_action` (except private bookmarks), `manage_facebook_page` when it goes live, announces, changes, ends or deletes a live video or creates a lead form, the YouTube comment and live chat writes, live chat bans, abuse reports and the YouTube deletions, `manage_chatgpt_ads` when it spends money or cannot be undone (activating, archiving, updating, or creating something active; pausing and paused drafts run straight away), `manage_tiktok_ads` when it can spend money or cannot be undone (resuming, deleting, disconnecting, changing a budget, creating something active, giving people, partners or other ad accounts access to the Business Center, its ad accounts, audiences or creatives, or an `api_call` or area action that deletes, cannot be undone, moves money, resumes, enables or changes budgets or bids; pausing, renaming, paused drafts and reads run straight away), `manage_pinterest_ads` when it can spend money or cannot be undone (resuming, archiving, disconnecting, deleting through the API, changing a budget or bid, creating or setting something ACTIVE, or a write to its business access or shared audience operations; pausing, renaming and paused creates run straight away), `manage_x_ads` when it can spend money, publish or cannot be undone (resuming, deleting, disconnecting, promoting a post in a line item, publishing a public post, changing a budget or bid, or creating, boosting or setting something ACTIVE; pausing, renaming, targeting, sending media to X, making a website card and paused creates and boosts run straight away), `manage_linkedin_ads` when it can spend money, gives access or cannot be undone (resuming, deleting, disconnecting, adding or removing a member of the ad account, changing the budget, bid, schedule or campaign group of something that exists, or creating, boosting or setting something ACTIVE; pausing, archiving, renaming, posts and images only for ads, lead forms, conversions and drafts run straight away), `manage_meta_ads` when it can spend money or cannot be undone (resuming, archiving, deleting, disconnecting, changing the budget, spend cap or end date of something that exists, or creating or boosting something active; pausing, renaming, creatives, dry runs and paused creates and boosts run straight away), `create_webhook_subscription`, `delete_webhook_subscription`, `test_webhook_subscription`, `manage_webhook_settings` when it changes or removes where events go or sends a test notification, `approve_post`, `reject_post`, `withdraw_pending_post`, `manage_profile` disconnecting a network, `purchase_phone_number`, `send_sms`, `release_phone_number`, `fix_phone_number_kyc`, `manage_phone_kyc_links`, `manage_phone_number` when it sets a number to forward calls to, `save_post` on Pinterest, Telegram invoices and Business stories, deleting a Google review reply, changing the website, a phone or the booking, ordering, WhatsApp, SMS or other links of a Google Business location and forwarding the Telegram bot's messages to another URL (these two with the `confirm: true` those tools already take), plus `comment_action` / `hide_comment` when they edit a comment or ban its author. `delete_user` deletes only when `confirm_username` repeats the profile name. Uploads with a `scheduledDate` or `addToQueue` run straight away, because a scheduled or queued post can still be reviewed and cancelled before it publishes; this also lets scheduled, unattended runs post. ChatGPT, which asks the user before every write tool, keeps the single-step tools.

Reddit publishing is switched off while the Reddit app is unavailable: `reddit` is not offered as a platform and asking for it fails with `reddit_unavailable`. Self-hosters can set `UPLOAD_POST_REDDIT_ENABLED=true` once it is back.

### Files of the ChatGPT conversation

In ChatGPT, `upload_video`, `upload_photos` and `upload_document` also take files of the conversation: `videoFile`, `coverFile` (the cover on every selected platform that takes one), `subtitleFile` (with `subtitleLanguage`; YouTube, X, Bluesky and LinkedIn), `youtubeThumbnailFile`, `youtubeSubtitleFiles` (with `youtubeSubtitleLanguages`), `photoFiles` and `documentFile`, and `send_dm` takes the images of an Instagram DM in `image_files` (up to 10, JPEG or PNG, 8 MB each), declared in `_meta["openai/fileParams"]`. ChatGPT fills each one with `{ download_url, file_id, mime_type?, file_name? }`, and the temporary `download_url` is used as the media URL. That link lasts about 5 minutes, so the thumbnail is sent as a file, and the document of a scheduled or queued post is first copied to Upload-Post staging (50 MB at most each), because the API only parks its own copy of it when it comes from there; videos and photos are always copied when the post is created. Subtitles always go through staging, so the API can tell their format from the file name; so do the images of a DM, because Meta downloads them itself: it gets our copy with the real image type, and nothing is sent unless every image is stored. The idempotency key ignores `download_url`. Other clients do not see these parameters. `open_upload_studio` stays as the way for files on the user's device.

### Images without a URL

When an agent made the image itself and nobody is there to pick a file (a scheduled task, for example), each item of `photosPathsOrUrls` in `upload_photos` can also be the image itself as a data URI: `data:image/png;base64,...` (PNG, JPEG, WebP or GIF). Order is kept and URLs can be mixed in. On the hosted server a whole call can take up to 10 MB, about 7 MB of images; for more, pass URLs.

### ChatGPT video upload UI

`open_upload_studio` renders a ChatGPT Apps component for file-based publishing: one video, one or more images (up to 10, for a carousel; pass `mediaType: "photos"`), or a PDF document for LinkedIn (pass `mediaType: "document"`; the file is staged unchanged and published with `upload_document`). For each file the widget creates a short-lived Upload-Post/R2 staging upload, PUTs the file directly to R2 (files up to 200 MB are read into memory first, since some mobile pickers hand over files the browser cannot stream; network errors are retried twice with the same signed URL) and completes the upload, one file at a time, then calls `upload_video` or `upload_photos` with the returned temporary media URLs in order. For photos it can instead hand the staged URLs back to ChatGPT ("Send to ChatGPT"), which then calls `upload_photos` itself, e.g. with a different caption per platform. `upload_video` and `upload_photos` refuse `/mnt/data` and sandbox attachment paths and point the model at the Studio. When the user asked for a publish date, ChatGPT passes `scheduledDate` (and `timezone`) to `open_upload_studio`: the Studio shows the date, its button reads "Schedule …", and the publish call and the hand-off message carry both; without a date the button publishes right away.

The widget speaks the ChatGPT Apps SDK bridge, so it is **only advertised to ChatGPT** (detected from `clientInfo` at `initialize`; override the match with `UPLOAD_POST_STUDIO_CLIENTS=<regex>`). Every other host (claude.ai, Claude Desktop, Claude Code, Cursor, …) does not see the tool or its `ui://` resource; instead `create_media_upload` / `complete_media_upload` are exposed to the model with step-by-step guidance, and `upload_video` tells the assistant to ask for a public URL or send the user to the dashboard when the client cannot PUT the file itself.

The staging object is deleted after 24 hours whether it is used or not. Scheduled/queued posts remain safe because `upload_video` copies the temporary URL into the existing durable scheduler storage before execution.

Claude and other MCP clients can use the same flow without the ChatGPT UI: call `create_media_upload`, PUT the file to `upload_url`, call `complete_media_upload`, then pass `media_url` to `upload_video`.

Set `UPLOAD_POST_R2_CONNECT_DOMAINS` on the MCP host to the comma-separated origins used by the backend's R2 signed URLs when they differ from the defaults (for example `https://<account>.r2.cloudflarestorage.com,https://<bucket>.<account>.r2.cloudflarestorage.com`) so the ChatGPT component CSP allows the browser PUT.

The R2 bucket CORS policy must allow browser uploads. A restrictive policy can include your actual widget origin; for fastest validation, use:

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

### Connect social accounts from the chat (MCP Apps)

`open_social_accounts` shows one card per network (TikTok, Instagram, YouTube, LinkedIn, Facebook, X, Threads, Pinterest, Bluesky, Google Business, Telegram and the rest under "More networks"), each marked connected, needs reconnecting or not connected. It is an [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) view (`ui://upload-post/social-accounts.html`, `text/html;profile=mcp-app`), built on the open standard rather than the ChatGPT-only bridge.

- **One button per network.** The click asks the server for a link at that moment (the view calls `create_social_connect_link`, visible to the view only) and opens it in a new tab through the host (`ui/open-link`): network sign-ins such as TikTok, Meta or Google do not run inside an iframe. The link is a signed one-click page of the selected profile that shows only that network, with no Upload-Post login, and it names the network (`&connect=tiktok`) so the page starts that connection by itself: the user goes through Upload-Post straight to the network's sign-in; networks connected with a form (Bluesky, Telegram, Discord, Mastodon, WordPress, …) open the profile's full connection page. For a profile the MCP did not create, the link is minted with `preserve_settings`, so its white-label connection settings (logo, texts, redirect, platform list) are never touched. The dashboard is only the fallback: several profiles and none selected, or the API not answering.
- **No "done" needed.** After a click the view checks again every 5 s, for at most 3 minutes per click and 120 checks per view, and stops as soon as the network is connected. A new connection turns the card green and updates the model's context (`ui/update-model-context`); a "Continue in the chat" button sends a message only when the user clicks it.
- **Who sees it.** Only hosts that declare MCP Apps support in `initialize` (`capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes` containing `text/html;profile=mcp-app`). Hosts that do not declare it keep the text flow (`list_users` → `get_connect_link`). `UPLOAD_POST_MCP_APPS=off` turns the view off for everyone.
- Expired connections (`reauth_required`) get the same signed link as new ones, in the view and in upload errors.

### Review and publish from the composer in the chat (MCP Apps)

`open_composer` shows Upload-Post's own web composer inside the chat (MCP Apps view `ui://upload-post/composer.html`, `text/html;profile=mcp-app`), prefilled with the post the user asked for: profile (`user`), `platforms`, `mediaType` (`video`, `photos` or `text`), `title`, `description`, `firstComment`, `scheduledDate`, `timezone`, `addToQueue`, optional public `mediaUrls` (sent to the composer as `video` / `photos`, with `mediaType` as `post_type`), and `platformOptions` with the same keys as `upload_video` / `upload_photos` / `upload_text` (for example `tiktokCoverTimestamp`, `tiktokPrivacyLevel`, `youtubePrivacyStatus`, `pinterestBoardId`, `facebookPageId`, `instagramMediaType`). The user sees every option, changes what they want, adds the file from their computer and publishes or schedules from the composer; the tool itself publishes nothing. The direct upload tools remain for posts whose options are all known and whose media is a public URL.

- **Sign-in.** The tool asks the API for a one-time code (`POST /api/uploadposts/embed/session` with the session's key, and `X-Act-As-User` when acting as a team owner) and returns it in the result's `_meta` (`"upload-post/composer"`: `code`, `expires_in`, `expires_at`, `app_origin`, `path`), never in the text or `structuredContent` the model reads. `structuredContent.prefill` holds the prefill. The code is single use and short-lived; when the view opens late, is reloaded, or the composer refuses the code, it asks `create_composer_session` (visible to the view only) for a new one.
- **Framing.** The resource's content item declares the app origin in `_meta.ui.csp.frameDomains`. On Claude it also sets `_meta.ui.domain` to Claude's sandbox host for this server's URL, so the app can allow exactly that host in its `frame-ancestors`. The view reads what the host granted (`hostCapabilities.sandbox.csp.frameDomains`); when the app's origin is not granted, or the composer does not load, it offers to open the composer in a new tab (`ui/open-link`) with a fresh code.
- **Talking to the composer.** The view frames `<app>/embed/compose#code=…&prefill=<base64url JSON>` (a long prefill goes by `postMessage` instead) and only accepts messages from that iframe and origin: `upload-post:ready`, `upload-post:resize` (the iframe takes that height and the view reports its size with `ui/notifications/size-changed`), `upload-post:published` (a short confirmation replaces the composer and `ui/update-model-context` tells the model the `request_id` and whether it was scheduled or sent for team approval (`pending_approval`); "Continue in the chat" sends a message only when clicked), `upload-post:error`, and `upload-post:open-link` (opened through the host with `ui/open-link`, only for https pages of Upload-Post and the supported networks). The iframe is at least 640 px tall, since the composer's dialogs do not count in its reported height; where the host offers full screen, a button asks for it (`ui/request-display-mode`).
- **Who sees it.** The same hosts as the social accounts view, except ChatGPT, whose Upload Studio is its composer. Options the composer cannot take in a prefill (nested lists such as `youtubeSubtitles`) are named in the tool's answer so the user sets them there.
- **ChatGPT, behind a switch.** With `UPLOAD_POST_STUDIO_EMBED=on`, `open_upload_studio` also returns a one-time code in `_meta`, its resource lists the app origin in both CSP forms (`openai/widgetCSP.frame_domains` and `ui.csp.frameDomains`), and the Studio shows the composer in place of its own form, which stays as the fallback when the composer does not load. Off (the default), ChatGPT's tools and Studio are unchanged.

---

## Local / development

```bash
git clone https://github.com/Upload-Post/upload-post-mcp.git
cd upload-post-mcp
npm install
npm run build

# stdio (default — used by Claude Desktop, Cursor)
UPLOAD_POST_API_KEY=... node dist/index.js

# HTTP streamable (for hosted deployments)
UPLOAD_POST_API_KEY=... node dist/index.js --http --port 8080
```

Inspect the live tool surface with the official inspector:

```bash
npx @modelcontextprotocol/inspector node dist/index.js
```

---

## Configuration

| Env var                   | Mode    | Default                            | Description                              |
|---------------------------|---------|------------------------------------|------------------------------------------|
| `UPLOAD_POST_API_KEY`     | stdio   | — (required)                       | Single user's Upload-Post API key. **Ignored in `--http` mode** — keys come per request. |
| `UPLOAD_POST_BASE_URL`    | both    | `https://api.upload-post.com/api`  | Override for self-hosted / staging.      |
| `UPLOAD_POST_ACT_AS_USER` | stdio   | —                                  | Team members: the account owner's email, sent as `X-Act-As-User` so the server acts on the owner's account with the member's role. Never applied in `--http` mode. |
| `UPLOAD_POST_MCP_PORT`    | http    | `8080`                             | Port for `--http` mode.                  |
| `UPLOAD_POST_MCP_STATELESS` | http | on                                | Who is served MCP `2026-07-28`: `on` = every client but ChatGPT, `all` = every client, `off` = none. The rest fall back to `initialize`. |
| `UPLOAD_POST_MCP_MAX_BODY_MB` | http | `10`                            | Largest `/mcp` request body accepted; bigger ones get `413`. |
| `UPLOAD_POST_MCP_VALIDATE_API_KEYS` | http | `true`                    | Check a pasted API key once against `GET /uploadposts/me` (cached) before opening a session for it; a rejected key gets `401`. |
| `UPLOAD_POST_MCP_KEY_CHECK_TTL_MS` | http | `600000`                   | How long an accepted key is trusted before it is checked again. |
| `UPLOAD_POST_MCP_SESSION_SECRET` | http | random at start              | Key that signs session ids. Set it (any long random string) so sessions survive a restart or a deploy, and give every replica the same one. |
| `UPLOAD_POST_MCP_MAX_SESSIONS` | http | `2000`                         | Sessions kept in memory (about 2 MB each); past it the longest-idle one leaves memory and is rebuilt on its next request. Not a limit on how many sessions exist. |
| `UPLOAD_POST_MCP_MAX_SESSIONS_PER_KEY` | http | `200`                  | Sessions of one credential kept in memory; past it that credential's own longest-idle one leaves memory (and is rebuilt when used again). |
| `UPLOAD_POST_MCP_SESSION_TTL_MS` | http | `1800000`                    | Idle time after which a session leaves memory. It still works afterwards: it is rebuilt on its next request. |
| `UPLOAD_POST_MCP_AUTH_FAIL_MAX` | http | `20`                          | `401`s on `/mcp` one client IP may collect per window; past it that IP gets `429` + `Retry-After` (sessions and keys already verified still pass; one request per probe interval is checked normally). `0` turns it off. |
| `UPLOAD_POST_MCP_AUTH_FAIL_WINDOW_S` | http | `300`                    | Window for the count above; a held IP is released this long after its last failure. |
| `UPLOAD_POST_MCP_AUTH_FAIL_PROBE_S` | http | `30`                      | While held, one request per this many seconds goes through the normal auth path. |
| `UPLOAD_POST_MCP_TRUST_PROXY` | http | `auto`                          | Whether the client IP is the last `X-Forwarded-For` hop: `auto` (only when the peer is a private address, i.e. a local reverse proxy), `true` or `false`. |
| `UPLOAD_POST_MCP_ALLOW_LOCAL_FILES` | http | `false`                  | Let tools read media from file paths on the server's disk. Off for a shared host (only http(s) URLs are accepted); turn it on only when the HTTP server runs next to your own files. stdio always allows paths. |
| `UPLOAD_POST_MCP_APPS`    | both    | on                                 | `off` stops advertising MCP Apps views (the social accounts cards and the composer) to every host. |
| `UPLOAD_POST_APP_URL`     | both    | `https://app.upload-post.com`      | Web app that serves the embedded composer (`/embed/compose`); its origin goes in the views' `frameDomains`. |
| `UPLOAD_POST_MCP_PUBLIC_URL` | http | `<OAUTH_ISSUER>/mcp`, else unset   | This server's URL as users add it. Used to compute Claude's sandbox host (`ui.domain`) for the composer view; unset = no `ui.domain`. |
| `UPLOAD_POST_STUDIO_EMBED` | both   | off                                | `on` makes ChatGPT's upload Studio show the embedded composer (keeping its own form as the fallback). |
| `OPENAI_APPS_CHALLENGE_TOKEN` | http | Current Upload-Post challenge token | Optional override for ChatGPT Apps domain verification at `/.well-known/openai-apps-challenge`. |

CLI flags:

- `--http` — start the streamable HTTP transport instead of stdio
- `--port <n>` — port for HTTP mode

HTTP endpoints:

- `POST /mcp` — JSON-RPC over MCP streamable HTTP. **Requires `Authorization: ApiKey <key>` (or `Bearer <key>`)** on every request. The key is the user's own Upload-Post API key; the server uses it only for that request or session and stores nothing.
- `GET /healthz` — liveness probe, always open. Returns `{"ok":true}`.
- `GET /health` — the same, plus session and stateless request figures when the request is made on the machine itself (inside the container) and not through a proxy.

Auth model in `--http` mode is the same pattern Resend, Tavily, Brave Search and other API-key-native services use for their hosted MCPs: the upstream key *is* the auth.

---

## Deploy with Docker

The repo ships with a multi-stage `Dockerfile` and a `.dockerignore`. On any Docker-capable PaaS (Fly.io, Railway, Render, Cloud Run, fly machines, your own box…):

1. Point the PaaS at this repo and select **Dockerfile** as the build pack.
2. **Port: 8080** (matches `EXPOSE 8080`).
3. **Environment variables**: none are required. Optionally set `UPLOAD_POST_BASE_URL` if you point at staging.
4. **Health check path**: `/healthz` (HTTP, port 8080).
5. **Domain**: attach a domain, e.g. `mcp.your-domain.com`, and provision TLS (most PaaS do this automatically via Let's Encrypt).

Deploy. The server is now ready for any number of users. Each user adds the endpoint to their MCP client config with **their own** Upload-Post API key:

```jsonc
{
  "mcpServers": {
    "upload-post": {
      "url": "https://mcp.your-domain.com/mcp",
      "headers": {
        "Authorization": "ApiKey USER_OWN_UPLOAD_POST_API_KEY"
      }
    }
  }
}
```

> Without an `Authorization` header the server returns `401`. The header is the only credential — invalid Upload-Post keys will surface as upstream errors on the first tool call.

Local test of the production image:

```bash
docker build -t upload-post-mcp .
docker run --rm -p 8080:8080 upload-post-mcp
curl http://localhost:8080/healthz   # → {"ok":true}
curl -i -X POST http://localhost:8080/mcp \
  -H "content-type: application/json" \
  -d '{}'                               # → 401 (no Authorization)
```

---

## Tips for prompting the agent

- Prefer **public URLs** over local paths when uploading — local paths only work if the MCP server runs on the user's machine, and only for photos, videos, audio, PDF / PPT / PPTX / DOC / DOCX documents and subtitles (by file extension).
- In ChatGPT Apps, prefer `open_upload_studio` for user-selected video, image and PDF files. It avoids local-path handoff issues by uploading to short-lived Upload-Post/R2 staging, then passing temporary media URLs to `upload_video` / `upload_photos` / `upload_document`.
- In any other client with a local file: if the client can run HTTP requests (Claude Code, Cursor, a script), stage it with `create_media_upload` → PUT the bytes to `upload_url` → `complete_media_upload`, then pass the returned `media_url` to `upload_video`. Hosted chats without that ability (claude.ai) need a public HTTPS URL or the dashboard at https://app.upload-post.com.
- To send video **bytes directly** (a client that holds the file rather than a URL), pass `videoBase64` to `upload_video` instead of `videoPathOrUrl`. The server writes it to a temp file, uploads, then deletes it. Inline bytes are capped at `UPLOAD_POST_MAX_INLINE_MB` (default 100 MB), and in `--http` mode the whole request at `UPLOAD_POST_MCP_MAX_BODY_MB` (default 10 MB, roughly 7 MB of video once base64-encoded) — for larger videos use a public URL.
- Always create the profile first (`create_user`) and connect socials in the Upload-Post dashboard before publishing.
- For scheduled posts, pass ISO 8601 dates with timezone, e.g. `"2026-12-25T10:00:00Z"` + `"timezone": "Europe/Madrid"`.

---

## Privacy & data handling

This server is a **stateless proxy** to the Upload-Post API. Per request, the only data it processes is the user's API key (or OAuth access token resolved to one) and the arguments of the tool call being executed. No user data is persisted by the MCP container itself.

- **What we receive per request**: the `Authorization` header, the MCP tool name + arguments, and any media URLs/paths the agent passes.
- **What we forward**: the tool arguments to the Upload-Post API on behalf of the authenticated user.
- **What we store**: nothing per-user. OAuth tokens are stored upstream in the Upload-Post backend, hashed (SHA-256), so a breach of token storage cannot impersonate users.
- **What we log**: HTTP method, path, status code, and an opaque request ID. No tool arguments, no API keys, no tokens.

Full Upload-Post privacy policy (data collection, retention, third-party sharing, contact, GDPR/CCPA): **https://upload-post.com/privacy**

To revoke a connector's access at any time, open **Connected Apps** in [app.upload-post.com](https://app.upload-post.com).

---

## Security

- All traffic is TLS-terminated at the edge (HTTPS only).
- `/mcp` requires a valid `Authorization` header on every request; OAuth access tokens are short-lived (1 h access + 90 d refresh with rotation per RFC 6749 §10.4).
- The server validates the `Origin` header against an allow-list (`claude.ai`, `claude.com`, `chatgpt.com`, `chat.openai.com`, `app.upload-post.com`, `localhost`) to mitigate DNS-rebinding attacks from browser-based clients. Extend with `OAUTH_EXTRA_ALLOWED_ORIGINS` (comma-separated) when self-hosting behind a custom dashboard.
- OAuth metadata is served both at `/.well-known/oauth-protected-resource` and at the path-inserted form `/.well-known/oauth-protected-resource/mcp` (RFC 9728 §3.1), and likewise for `oauth-authorization-server`.
- In `--http` mode the server writes one stderr line per failed request and per OAuth/well-known request (method, path, status, auth scheme, user agent — never query strings or credentials). Set `UPLOAD_POST_MCP_ACCESS_LOG=all` to log every request or `off` to disable it.
- If ChatGPT shows `redirect_uri not on allow-list` during OAuth, add the exact `redirect_uri` from the failing authorize request to the Upload-Post backend OAuth redirect allow-list. For ChatGPT clients this is typically on `https://chatgpt.com/.../oauth/callback` or `https://chat.openai.com/.../oauth/callback`.
- OAuth redirect callbacks are pre-allowed for: Claude (claude.ai/claude.com), ChatGPT, Cursor, VS Code (stable + Insiders), Smithery, Glama, Toolhouse, Perplexity (standard + Enterprise), Mistral Studio debugger and Postman — plus any `http://localhost`/loopback redirect (RFC 8252), which covers Claude Code, Windsurf, Cline, Continue, Goose, Gemini CLI and other `mcp-remote`-style clients. Platforms without a documented fixed callback (e.g. Grok, Le Chat production) are added on request.
- All tools declare MCP `readOnlyHint`/`destructiveHint` annotations so clients can surface confirmation prompts for destructive operations, and the tools that publish or message people also require an explicit `confirmed: true` (see [Confirmation before acting](#confirmation-before-acting)).

Report a security issue: **info@upload-post.com** (encrypted PGP available on request).

---

## License

MIT © Upload-Post
