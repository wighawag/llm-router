CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    day TEXT NOT NULL,
    month TEXT NOT NULL,
    player TEXT NOT NULL,
    tier TEXT NOT NULL,
    alias TEXT NOT NULL,
    route TEXT,
    game_id TEXT,
    stream INTEGER NOT NULL,
    status INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL,
    provider_cost_usd REAL,
    usage_estimated INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    failovers INTEGER NOT NULL,
    error TEXT
);
CREATE INDEX IF NOT EXISTS requests_day_player ON requests (day, player);
CREATE INDEX IF NOT EXISTS requests_month ON requests (month);
CREATE INDEX IF NOT EXISTS requests_game ON requests (game_id);
CREATE TABLE IF NOT EXISTS attempts (
    request_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    day TEXT NOT NULL,
    route TEXT NOT NULL,
    ok INTEGER NOT NULL,
    status INTEGER,
    error TEXT,
    latency_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_day_route ON attempts (day, route);
