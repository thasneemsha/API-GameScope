
```Mermaid

title  Twitch + RAWG Game Lookup

participant Browser
participant App Server
participant id.twitch.tv
participant api.twitch.tv
participant api.rawg.io

group Deliver Form

Browser->(1)App Server: **HEADER**\nGET / HTTP/1.1\nHost: localhost:3000

note over App Server: fs.createReadStream("html/index.html")\n.pipe(res)

App Server->(1)Browser: **HEADER**\nHTTP/1.1 200 OK\nContent-Type: text/html\n**BODY**\n[HTML] index.html — search form

end

group User Submits Form

Browser->(1)App Server: **HEADER**\nGET /search?game={game_name} HTTP/1.1\nHost: localhost:3000

note over App Server: Parse query string\nuser_input.get("game")\nCheck cache/token.json for valid token

end

group OAuth 2.0 Client Credential — Token Exchange (cache miss only)

opt Token not cached or expired

App Server->(1)id.twitch.tv: **HEADER**\nPOST /oauth2/token HTTP/1.1\nHost: id.twitch.tv\nContent-Type: application/x-www-form-urlencoded\n**BODY**\nclient_id={client_id}&client_secret={client_secret}\n&grant_type=client_credentials

note over id.twitch.tv,App Server: App identifies itself with client_id (public) and\nclient_secret (private) to prove it owns the registered app.\ngrant_type=client_credentials means no user login required —\nthis is a machine-to-machine token.

id.twitch.tv->(1)App Server: **HEADER**\nHTTP/1.1 200 OK\n**BODY**\n[JSON]\n{\n  "access_token": "{token}",\n  "expires_in": 5011271,\n  "token_type": "bearer"\n}

note over App Server: Save to cache/token.json\n{\n  access_token: "{token}",\n  expires_at: Date.now() + (expires_in * 1000) - 60000\n}

end

end

group API 1 — Twitch Game Lookup

App Server->(1)api.twitch.tv: **HEADER**\nGET /helix/games?name={game_name} HTTP/1.1\nHost: api.twitch.tv\nAuthorization: Bearer {token}\nClient-Id: {client_id}

note over api.twitch.tv,App Server: Twitch requires both headers on every API call:\n• Authorization: Bearer — proves the token is valid\n• Client-Id — identifies which registered app is calling

api.twitch.tv->(1)App Server: **HEADER**\nHTTP/1.1 200 OK\n**BODY**\n[JSON]\n{\n  "data": [{\n    "id": "27471",\n    "name": "Minecraft",\n    "box_art_url": "https://static-cdn.jtvnw.net/...{width}x{height}.jpg"\n  }]\n}

note over App Server: Extract data[0].name → twitch_name\nReplace {width}x{height} in box_art_url → "188x250"\nBuild twitch_link = "https://www.twitch.tv/directory/game/{twitch_name}"\nNow call RAWG — API 2 starts here inside API 1's callback\n(this is what guarantees synchronous execution)

end

group API 2 — RAWG Game Details

App Server->(1)api.rawg.io: **HEADER**\nGET /api/games?search={twitch_name}&key={rawg_key}&page_size=1 HTTP/1.1\nHost: api.rawg.io

note over api.rawg.io,App Server: RAWG only uses an API key in the query string —\nno Authorization header needed.\npage_size=1 limits response to the top result only.

api.rawg.io->(1)App Server: **HEADER**\nHTTP/1.1 200 OK\n**BODY**\n[JSON]\n{\n  "results": [{\n    "name": "Minecraft",\n    "rating": 4.43,\n    "metacritic": 83,\n    "released": "2011-11-18",\n    "background_image": "https://media.rawg.io/...",\n    "genres": [{"name":"Action"},{"name":"Indie"}],\n    "platforms": [{"platform":{"name":"PC"}}, ...],\n    "playtime": 73\n  }]\n}

note over App Server: Extract results[0]\nMap genres array → join names as string\nMap platforms array → slice first 4 → join names\nPackage all fields into result object\nCall send_results(result, 200, res)

end

group Send Results to Browser

App Server->(1)Browser: **HEADER**\nHTTP/1.1 200 OK\nContent-Type: text/html\n**BODY**\n[HTML] Results page containing:\n• Game poster (background_image from RAWG)\n• Game title (from Twitch)\n• RAWG rating + Metacritic score\n• Genres + Platforms + Release date\n• ▶ Watch on Twitch button (link built from Twitch data)

end
```
