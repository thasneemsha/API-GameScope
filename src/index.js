// ============================================================
//  GameScope — CS355 Final Project (Spring 2026)
//  Mashup: Twitch API (OAuth 2.0 Client Credentials) + RAWG API (API Key)
//
//  Flow:
//    1. User visits "/" → served index.html form
//    2. User submits game name → GET /search?game=...
//    3. Server gets/caches Twitch OAuth token
//    4. Server calls Twitch /helix/games  (API 1)
//    5. Inside Twitch callback → Server calls Twitch /helix/streams (still API 1, same token)
//    6. Inside streams callback → Server calls RAWG /api/games (API 2)
//    7. Server combines all data → sends results HTML to user
// ============================================================

const fs    = require("fs");
const http  = require("http");
const https = require("https");

// ------------- Configuration --------------------------------
const credentials   = require("./auth/credentials.json");
const port          = process.env.PORT || 3000;

const client_id     = credentials["Client-ID"];
const client_secret = credentials["Client-Secret"];
const rawg_key      = credentials["RAWG-Key"];

const twitch_token_host = "id.twitch.tv";
const twitch_token_path = "/oauth2/token";
const twitch_api_host   = "api.twitch.tv";
const rawg_host         = "api.rawg.io";

const global_headers    = { "Content-Type": "text/html; charset=utf-8" };

// Token cache file (persists across restarts)
const token_cache_file  = "./cache/token.json";

// Ensure cache directory exists
if (!fs.existsSync("./cache")) fs.mkdirSync("./cache");

// ============================================================
//  Server Setup
// ============================================================
const server = http.createServer();
server.on("request", request_handler);
server.on("listening", listen_handler);
server.listen(port);

function listen_handler() {
    console.log(`Now Listening on Port ${port}`);
    console.log(`\n  Server running at http://localhost:${port}\n`);
}

// ============================================================
//  Route Handler
// ============================================================
function request_handler(req, res) {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);

    if (req.url === "/") {
        // Serve the search form
        const form = fs.createReadStream("html/index.html");
        res.writeHead(200, global_headers);
        form.pipe(res);
    }
    else if (req.url.startsWith("/search")) {
        const params = new URL(req.url, `http://${req.headers.host}`).searchParams;
        const game   = (params.get("game") || "").trim();

        if (!game) {
            send_error(400, "Please enter a game name.", res);
        } else {
            get_token(game, res);
        }
    }
    else if (req.url === "/favicon.ico") {
        res.writeHead(204);
        res.end();
    }
    else {
        send_error(404, `The page <code>${req.url}</code> was not found.`, res);
    }
}

// ============================================================
//  STEP 1 — Get Twitch Token (with disk cache)
//
//  Checks cache/token.json first. If the token is still valid,
//  skips straight to call_twitch_game(). Otherwise fetches a
//  fresh token via POST to id.twitch.tv.
// ============================================================
function get_token(game, res) {
    fs.readFile(token_cache_file, { encoding: "utf8" }, function(err, raw) {
        if (!err) {
            try {
                const cached = JSON.parse(raw);
                if (Date.now() < cached.expires_at) {
                    console.log("  [token] Using cached token");
                    call_twitch_game(game, cached.access_token, res);
                    return;
                }
            } catch (_) {}
        }
        console.log("  [token] Fetching new token from Twitch");
        fetch_new_token(game, res);
    });
}

// POST to Twitch's token endpoint
function fetch_new_token(game, res) {
    const body = `client_id=${client_id}&client_secret=${client_secret}&grant_type=client_credentials`;

    const options = {
        hostname: twitch_token_host,
        path:     twitch_token_path,
        method:   "POST",
        headers: {
            "Content-Type":   "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body)
        }
    };

    const req = https.request(options);
    req.once("response", (r) => collect_stream(r, on_token_response, game, res));
    req.once("error",    ()  => send_error(500, "Could not reach Twitch token server.", res));
    req.setTimeout(6000, function() { req.destroy(); send_error(504, "Twitch token request timed out.", res); });
    req.write(body);
    req.end();
}

function on_token_response(body, status, game, res) {
    if (status < 200 || status >= 300) {
        return send_error(500, `Twitch token error (HTTP ${status}).`, res);
    }
    try {
        const data  = JSON.parse(body);
        const entry = {
            access_token: data.access_token,
            expires_at:   Date.now() + (data.expires_in * 1000) - 60_000   // 1-min safety buffer
        };
        fs.writeFile(token_cache_file, JSON.stringify(entry), () => {});    // fire-and-forget
        call_twitch_game(game, data.access_token, res);
    } catch (_) {
        send_error(500, "Failed to parse Twitch token.", res);
    }
}

// ============================================================
//  STEP 2 — Twitch /helix/games  (API 1, call A)
//
//  Gets the official game name + Twitch game_id so we can
//  look up live streams in the next step.
// ============================================================
function call_twitch_game(game, token, res) {
    console.log("  [API 1a] Calling Twitch /helix/games");

    const options = {
        hostname: twitch_api_host,
        path:     `/helix/games?name=${encodeURIComponent(game)}`,
        method:   "GET",
        headers: {
            "Authorization": `Bearer ${token}`,
            "Client-Id":     client_id
        }
    };

    const req = https.request(options);
    req.once("response", (r) => collect_stream(r, on_twitch_game, game, token, res));
    req.once("error",    ()  => send_error(500, "Could not reach Twitch API.", res));
    req.setTimeout(6000, function() { req.destroy(); send_error(504, "Twitch API timed out.", res); });
    req.end();
}

function on_twitch_game(body, status, original_query, token, res) {
    if (status < 200 || status >= 300) {
        return send_error(500, `Twitch API error (HTTP ${status}).`, res);
    }
    try {
        const data = JSON.parse(body);
        if (!data.data || data.data.length === 0) {
            return send_error(404, `No game found on Twitch for <em>"${escape_html(original_query)}"</em>.`, res);
        }
        const game_info = data.data[0];
        // game_info: { id, name, box_art_url, igdb_id }
        console.log(`  [API 1a] Twitch found: "${game_info.name}" (id: ${game_info.id})`);
        call_twitch_streams(game_info, token, res);   // ← synchronous: streams call starts HERE
    } catch (_) {
        send_error(500, "Failed to parse Twitch game data.", res);
    }
}

// ============================================================
//  STEP 3 — Twitch /helix/streams  (API 1, call B)
//
//  Uses the game_id from step 2 to get the top live streams
//  right now. Only called inside on_twitch_game callback.
// ============================================================
function call_twitch_streams(game_info, token, res) {
    console.log("  [API 1b] Calling Twitch /helix/streams");

    const options = {
        hostname: twitch_api_host,
        path:     `/helix/streams?game_id=${game_info.id}&first=5`,
        method:   "GET",
        headers: {
            "Authorization": `Bearer ${token}`,
            "Client-Id":     client_id
        }
    };

    const req = https.request(options);
    req.once("response", (r) => collect_stream(r, on_twitch_streams, game_info, res));
    req.once("error",    ()  => {
        // Non-fatal: continue with empty streams
        call_rawg(game_info, [], res);
    });
    req.setTimeout(6000, function() { req.destroy(); call_rawg(game_info, [], res); });
    req.end();
}

function on_twitch_streams(body, status, game_info, res) {
    let streams = [];
    if (status >= 200 && status < 300) {
        try {
            const data = JSON.parse(body);
            streams = data.data || [];
        } catch (_) {}
    }
    console.log(`  [API 1b] Got ${streams.length} live streams`);
    call_rawg(game_info, streams, res);   // ← synchronous: RAWG call starts HERE, inside Twitch callback
}

// ============================================================
//  STEP 4 — RAWG /api/games  (API 2)
//
//  Called inside on_twitch_streams, guaranteeing Twitch
//  has fully responded before we touch RAWG.
// ============================================================
function call_rawg(game_info, streams, res) {
    console.log("  [API 2] Calling RAWG /api/games");

    const options = {
        hostname: rawg_host,
        path:     `/api/games?search=${encodeURIComponent(game_info.name)}&key=${rawg_key}&page_size=1`,
        method:   "GET"
    };

    const req = https.request(options);
    req.once("response", (r) => collect_stream(r, on_rawg, game_info, streams, res));
    req.once("error",    ()  => send_error(500, "Could not reach RAWG API.", res));
    req.setTimeout(6000, function() { req.destroy(); send_error(504, "RAWG API timed out.", res); });
    req.end();
}

function on_rawg(body, status, game_info, streams, res) {
    if (status < 200 || status >= 300) {
        return send_error(500, `RAWG API error (HTTP ${status}).`, res);
    }
    try {
        const data    = JSON.parse(body);
        const results = data.results || [];
        const rawg    = results.length > 0 ? results[0] : null;
        send_results(game_info, streams, rawg, res);
    } catch (_) {
        send_error(500, "Failed to parse RAWG data.", res);
    }
}

// ============================================================
//  STEP 5 — Build + Send Results HTML
//
//  Combines Twitch game info, live streams, and RAWG details
//  into a single rich results page sent back to the browser.
// ============================================================
function send_results(game_info, streams, rawg, res) {

    // --- Extract RAWG fields (with safe fallbacks) ---
    const name          = rawg?.name           || game_info.name;
    const rating        = rawg?.rating         ?? null;
    const rating_count  = rawg?.ratings_count  ?? 0;
    const metacritic    = rawg?.metacritic      ?? null;
    const released      = rawg?.released        || null;
    const playtime      = rawg?.playtime        || null;
    const background    = rawg?.background_image || "";
    const genres        = (rawg?.genres         || []).map(g => g.name);
    const platforms     = (rawg?.platforms      || []).map(p => p.platform.name);
    const stores        = (rawg?.stores         || []).map(s => s.store.name);
    const developers    = (rawg?.developers     || []).map(d => d.name);
    const publishers    = (rawg?.publishers     || []).map(p => p.name);
    const esrb          = rawg?.esrb_rating?.name || null;
    const website       = rawg?.website         || null;
    const description   = rawg?.description_raw || null;
    const tags          = (rawg?.tags           || []).slice(0, 8).map(t => t.name);

    // Twitch box art (replace template dimensions)
    const box_art       = game_info.box_art_url
        ? game_info.box_art_url.replace("{width}", "200").replace("{height}", "267")
        : "";

    // --- Ratings breakdown ---
    const ratings_detail = (rawg?.ratings || []).map(r =>
        `<div class="rating-bar">
            <span class="rb-label">${escape_html(r.title)}</span>
            <div class="rb-track"><div class="rb-fill" style="width:${r.percent}%"></div></div>
            <span class="rb-pct">${r.percent.toFixed(0)}%</span>
        </div>`
    ).join("");

    // --- Live Streams ---
    const streams_html = streams.length === 0
        ? `<p class="no-streams">No live streams right now.</p>`
        : streams.map(s => {
            const thumb = s.thumbnail_url
                ? s.thumbnail_url.replace("{width}", "320").replace("{height}", "180")
                : "";
            const viewers = s.viewer_count.toLocaleString();
            return `
            <a class="stream-card" href="https://twitch.tv/${encodeURIComponent(s.user_login)}" target="_blank" rel="noopener">
                ${thumb ? `<img src="${escape_html(thumb)}" alt="stream thumbnail" class="stream-thumb">` : ""}
                <div class="stream-info">
                    <div class="stream-title">${escape_html(s.title)}</div>
                    <div class="stream-meta">
                        <span class="stream-user">${escape_html(s.user_name)}</span>
                        <span class="live-dot"></span>
                        <span class="stream-viewers">${viewers} viewers</span>
                    </div>
                    <div class="stream-lang">Language: ${escape_html(s.language.toUpperCase())}</div>
                </div>
            </a>`;
        }).join("");

    // --- Tags ---
    const tags_html = tags.length
        ? tags.map(t => `<span class="tag">${escape_html(t)}</span>`).join("")
        : "";

    // --- Platform badges ---
    const platform_html = platforms.map(p => `<span class="badge">${escape_html(p)}</span>`).join("");
    const genre_html    = genres.map(g    => `<span class="badge genre">${escape_html(g)}</span>`).join("");
    const store_html    = stores.map(s    => `<span class="badge store">${escape_html(s)}</span>`).join("");
    const dev_html      = developers.join(", ") || "—";
    const pub_html      = publishers.join(", ")  || "—";

    // --- Metacritic color ---
    const mc_color = metacritic === null ? "#888"
        : metacritic >= 75 ? "#66c97f"
        : metacritic >= 50 ? "#f4c542"
        : "#e05252";

    // --- Rating stars (out of 5) ---
    const star_pct = rating !== null ? (rating / 5) * 100 : 0;





    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escape_html(name)} — GameScope</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Syne:wght@400;600;700;800&family=DM+Sans:wght@300;400;500&display=swap" rel="stylesheet">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  :root {
    --bg:        #09090d;
    --surface:   #111118;
    --border:    rgba(255,255,255,0.07);
    --text:      #e4e4f0;
    --muted:     #5a5a72;
    --accent:    #7c5cbf;
    --accent2:   #3dbf8a;
    --danger:    #e05252;
    --warn:      #f4c542;
  }

  body {
    font-family: 'DM Sans', sans-serif;
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
  }

  /* ── Hero ── */
  .hero {
    position: relative;
    min-height: 340px;
    display: flex;
    align-items: flex-end;
    overflow: hidden;
  }
  .hero-bg {
    position: absolute; inset: 0;
    background-image: url('${escape_html(background)}');
    background-size: cover;
    background-position: center top;
    filter: blur(3px) brightness(0.3);
    transform: scale(1.05);
  }
  .hero-gradient {
    position: absolute; inset: 0;
    background: linear-gradient(to bottom, transparent 30%, var(--bg) 100%);
  }
  .hero-content {
    position: relative;
    display: flex;
    align-items: flex-end;
    gap: 28px;
    padding: 32px 40px;
    max-width: 1100px;
    width: 100%;
    margin: 0 auto;
  }
  .box-art {
    width: 120px;
    border-radius: 8px;
    box-shadow: 0 8px 40px rgba(0,0,0,0.6);
    flex-shrink: 0;
  }
  .hero-text h1 {
    font-family: 'Syne', sans-serif;
    font-size: clamp(28px, 4vw, 48px);
    font-weight: 800;
    line-height: 1.1;
    letter-spacing: -0.02em;
  }
  .hero-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 10px;
    align-items: center;
  }
  .badge {
    font-size: 11px;
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(255,255,255,0.08);
    color: #aaa;
    border: 1px solid var(--border);
  }
  .badge.genre { background: rgba(124,92,191,0.18); color: #b09ee0; border-color: rgba(124,92,191,0.3); }
  .badge.store { background: rgba(61,191,138,0.12); color: #6de0b4; border-color: rgba(61,191,138,0.25); }

  /* ── Nav ── */
  nav {
    max-width: 1100px;
    margin: 0 auto;
    padding: 18px 40px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    position: absolute;
    top: 0; left: 0; right: 0;
  }
  .logo { font-family: 'Syne', sans-serif; font-weight: 700; font-size: 18px; color: #fff; text-decoration: none; }
  .logo span { color: var(--accent); }
  .back-btn {
    font-size: 12px;
    color: var(--muted);
    text-decoration: none;
    border: 1px solid var(--border);
    padding: 6px 14px;
    border-radius: 6px;
    transition: all 0.2s;
  }
  .back-btn:hover { color: #fff; border-color: rgba(255,255,255,0.2); }

  /* ── Main grid ── */
  .main {
    max-width: 1100px;
    margin: 0 auto;
    padding: 32px 40px 64px;
    display: grid;
    grid-template-columns: 1fr 340px;
    gap: 28px;
  }
  @media (max-width: 760px) {
    .main { grid-template-columns: 1fr; padding: 24px 20px; }
    .hero-content { padding: 24px 20px; flex-direction: column; align-items: flex-start; }
  }

  /* ── Cards ── */
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 22px;
    margin-bottom: 20px;
  }
  .card-title {
    font-family: 'Syne', sans-serif;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--muted);
    margin-bottom: 16px;
  }

  /* ── Score row ── */
  .scores {
    display: flex;
    gap: 20px;
    flex-wrap: wrap;
  }
  .score-block { flex: 1; min-width: 120px; }
  .score-label { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 6px; }
  .score-val {
    font-family: 'Syne', sans-serif;
    font-size: 38px;
    font-weight: 800;
    line-height: 1;
  }
  .score-sub { font-size: 11px; color: var(--muted); margin-top: 4px; }

  .stars {
    display: inline-block;
    position: relative;
    font-size: 20px;
    line-height: 1;
    color: var(--muted);
  }
  .stars::before { content: "★★★★★"; }
  .stars-fill {
    position: absolute; top: 0; left: 0; overflow: hidden;
    width: ${star_pct.toFixed(1)}%;
    color: #f9c74f;
  }
  .stars-fill::before { content: "★★★★★"; }

  /* ── Ratings breakdown bars ── */
  .rating-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
  .rb-label { font-size: 12px; color: #bbb; width: 80px; flex-shrink: 0; text-transform: capitalize; }
  .rb-track { flex: 1; height: 5px; background: rgba(255,255,255,0.07); border-radius: 99px; overflow: hidden; }
  .rb-fill   { height: 100%; background: var(--accent); border-radius: 99px; }
  .rb-pct    { font-size: 11px; color: var(--muted); width: 36px; text-align: right; }

  /* ── Info table ── */
  .info-row { display: flex; justify-content: space-between; padding: 9px 0; border-bottom: 1px solid var(--border); gap: 12px; }
  .info-row:last-child { border-bottom: none; }
  .info-key   { font-size: 12px; color: var(--muted); flex-shrink: 0; }
  .info-value { font-size: 12px; color: #ccc; text-align: right; }

  /* ── Tags ── */
  .tags { display: flex; flex-wrap: wrap; gap: 7px; }
  .tag {
    font-size: 11px; padding: 4px 12px; border-radius: 999px;
    background: rgba(255,255,255,0.04);
    border: 1px solid var(--border);
    color: #888;
  }

  /* ── Description ── */
  .description {
    font-size: 13px;
    line-height: 1.7;
    color: #aaa;
    max-height: 120px;
    overflow: hidden;
    position: relative;
  }
  .description.expanded { max-height: none; }
  .desc-fade {
    position: absolute; bottom: 0; left: 0; right: 0;
    height: 48px;
    background: linear-gradient(transparent, var(--surface));
  }
  .description.expanded + .desc-fade { display: none; }
  .read-more { font-size: 12px; color: var(--accent); cursor: pointer; margin-top: 8px; display: inline-block; }

  /* ── Metacritic circle ── */
  .mc-circle {
    width: 64px; height: 64px;
    border-radius: 50%;
    border: 3px solid ${mc_color};
    display: flex; align-items: center; justify-content: center;
    font-family: 'Syne', sans-serif;
    font-size: 22px;
    font-weight: 800;
    color: ${mc_color};
  }

  /* ── Streams ── */
  .stream-card {
    display: flex; gap: 14px; align-items: flex-start;
    text-decoration: none; color: inherit;
    padding: 12px 0;
    border-bottom: 1px solid var(--border);
    transition: opacity 0.15s;
  }
  .stream-card:last-child { border-bottom: none; }
  .stream-card:hover { opacity: 0.75; }
  .stream-thumb { width: 100px; border-radius: 6px; flex-shrink: 0; }
  .stream-title { font-size: 12px; font-weight: 500; color: #ddd; line-height: 1.4; margin-bottom: 5px; }
  .stream-meta  { display: flex; align-items: center; gap: 7px; }
  .stream-user  { font-size: 11px; color: var(--accent); font-weight: 600; }
  .stream-viewers { font-size: 11px; color: var(--muted); }
  .stream-lang  { font-size: 10px; color: var(--muted); margin-top: 4px; }
  .live-dot { width: 7px; height: 7px; border-radius: 50%; background: #e04040; flex-shrink: 0; }
  .no-streams { font-size: 13px; color: var(--muted); padding: 8px 0; }

  /* ── Footer ── */
  footer { text-align: center; padding: 24px; font-size: 11px; color: #2a2a3a; }

  /* ── ESRB chip ── */
  .esrb { font-size: 11px; font-weight: 700; padding: 4px 12px; border-radius: 6px; background: rgba(255,255,255,0.06); color: #999; border: 1px solid var(--border); }
</style>
</head>
<body>

<div class="hero">
  <div class="hero-bg"></div>
  <div class="hero-gradient"></div>
  <nav>
    <a class="logo" href="/">Game<span>Scope</span></a>
    <a class="back-btn" href="/">← New Search</a>
  </nav>
  <div class="hero-content">
    ${box_art ? `<img class="box-art" src="${escape_html(box_art)}" alt="${escape_html(name)} box art">` : ""}
    <div class="hero-text">
      <h1>${escape_html(name)}</h1>
      <div class="hero-meta">
        ${genre_html}
        ${esrb ? `<span class="esrb">${escape_html(esrb)}</span>` : ""}
        ${released ? `<span class="badge">Released: ${escape_html(released)}</span>` : ""}
        ${playtime ? `<span class="badge">~${playtime}h avg playtime</span>` : ""}
      </div>
    </div>
  </div>
</div>

<div class="main">

  <!-- LEFT COLUMN -->
  <div>

    <!-- Scores -->
    <div class="card">
      <div class="card-title">Scores & Ratings</div>
      <div class="scores">

        ${rating !== null ? `
        <div class="score-block">
          <div class="score-label">RAWG User Rating</div>
          <div class="score-val" style="color:#f9c74f">${rating.toFixed(2)}<span style="font-size:16px;color:var(--muted)">/5</span></div>
          <div style="margin-top:6px"><span class="stars"><span class="stars-fill"></span></span></div>
          <div class="score-sub">${rating_count.toLocaleString()} ratings</div>
        </div>` : ""}

        ${metacritic !== null ? `
        <div class="score-block">
          <div class="score-label">Metacritic</div>
          <div style="margin-top:4px"><div class="mc-circle">${metacritic}</div></div>
          <div class="score-sub" style="margin-top:8px">Critic score</div>
        </div>` : ""}

      </div>

      ${ratings_detail ? `<div style="margin-top:20px"><div class="card-title">Rating Breakdown</div>${ratings_detail}</div>` : ""}
    </div>

    <!-- Description -->
    ${description ? `
    <div class="card">
      <div class="card-title">About</div>
      <div class="description" id="desc">${escape_html(description).replace(/\n/g, "<br>")}</div>
      <div class="desc-fade" id="desc-fade"></div>
      <span class="read-more" onclick="
        var d=document.getElementById('desc');
        var f=document.getElementById('desc-fade');
        var expanded=d.classList.toggle('expanded');
        this.textContent=expanded?'Show less':'Read more';
        f.style.display=expanded?'none':'block';
      ">Read more</span>
    </div>` : ""}

    <!-- Live Streams -->
    <div class="card">
      <div class="card-title">Live on Twitch right now</div>
      ${streams_html}
    </div>

    <!-- Tags -->
    ${tags_html ? `
    <div class="card">
      <div class="card-title">Tags</div>
      <div class="tags">${tags_html}</div>
    </div>` : ""}

  </div>

  <!-- RIGHT COLUMN -->
  <div>

    <!-- Game Info -->
    <div class="card">
      <div class="card-title">Game Info</div>
      ${released   ? `<div class="info-row"><span class="info-key">Released</span><span class="info-value">${escape_html(released)}</span></div>` : ""}
      ${dev_html   !== "—" ? `<div class="info-row"><span class="info-key">Developer</span><span class="info-value">${escape_html(dev_html)}</span></div>` : ""}
      ${pub_html   !== "—" ? `<div class="info-row"><span class="info-key">Publisher</span><span class="info-value">${escape_html(pub_html)}</span></div>` : ""}
      ${playtime   ? `<div class="info-row"><span class="info-key">Avg Playtime</span><span class="info-value">${playtime}h</span></div>` : ""}
      ${metacritic ? `<div class="info-row"><span class="info-key">Metacritic</span><span class="info-value" style="color:${mc_color};font-weight:600">${metacritic}</span></div>` : ""}
      ${esrb       ? `<div class="info-row"><span class="info-key">ESRB Rating</span><span class="info-value">${escape_html(esrb)}</span></div>` : ""}
      ${website    ? `<div class="info-row"><span class="info-key">Website</span><span class="info-value"><a href="${escape_html(website)}" target="_blank" rel="noopener" style="color:var(--accent)">Visit ↗</a></span></div>` : ""}
    </div>

    <!-- Platforms -->
    ${platform_html ? `
    <div class="card">
      <div class="card-title">Platforms</div>
      <div class="tags">${platform_html}</div>
    </div>` : ""}

    <!-- Available On -->
    ${store_html ? `
    <div class="card">
      <div class="card-title">Available On</div>
      <div class="tags">${store_html}</div>
    </div>` : ""}

    <!-- Twitch Info -->
    <div class="card">
      <div class="card-title">Twitch Info</div>
      <div class="info-row"><span class="info-key">Official Name</span><span class="info-value">${escape_html(game_info.name)}</span></div>
      <div class="info-row"><span class="info-key">Game ID</span><span class="info-value">${escape_html(game_info.id)}</span></div>
      <div class="info-row"><span class="info-key">Live Streams</span><span class="info-value">${streams.length > 0 ? streams.length + " shown" : "None right now"}</span></div>
    </div>

  </div>
</div>

<footer>GameScope — CS355 Final Project Spring 2026 &nbsp;·&nbsp; Twitch API + RAWG &nbsp;·&nbsp; Node.js (no npm)</footer>
</body>
</html>`;

    res.writeHead(200, global_headers);
    res.end(html);
}

// ============================================================
//  Utility: Error page
// ============================================================
function send_error(code, message, res) {
    const labels = { 400: "Bad Request", 404: "Not Found", 500: "Server Error", 504: "Gateway Timeout" };
    const label  = labels[code] || "Error";
    const html   = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>${code} — GameScope</title>
<style>
  body { font-family: sans-serif; background: #09090d; color: #e4e4f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; flex-direction: column; gap: 16px; }
  h1   { font-size: 48px; color: #7c5cbf; }
  p    { color: #888; font-size: 15px; }
  a    { color: #7c5cbf; text-decoration: none; font-size: 13px; border: 1px solid rgba(124,92,191,0.4); padding: 8px 18px; border-radius: 6px; }
</style></head><body>
  <h1>${code}</h1><p>${label} — ${message}</p><a href="/">← Back to Search</a>
</body></html>`;
    res.writeHead(code, global_headers);
    res.end(html);
}

// ============================================================
//  Utility: Collect chunked stream, then fire callback
//  Signature: callback(body_string, status_code, ...extra_args)
// ============================================================
function collect_stream(stream, callback, ...args) {
    const status = stream.statusCode;
    let body = "";
    stream.on("data", (chunk) => { body += chunk; });
    stream.on("end",  ()      => callback(body, status, ...args));
}

// ============================================================
//  Utility: Escape HTML special characters
// ============================================================
function escape_html(str) {
    if (typeof str !== "string") return String(str ?? "");
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}
