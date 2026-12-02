package db

import (
	"context"
	"time"

	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/configs"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func SetupPostgres(ctx context.Context) (*pgxpool.Pool, error) {
	if err := ensureDatabase(ctx, configs.Cfg.ConnectStr); err != nil {
		return nil, err
	}

	cfg, err := pgxpool.ParseConfig(configs.Cfg.ConnectStr)
	if err != nil {
		return nil, err
	}

	cfg.MaxConns = configs.Cfg.MaxConns
	cfg.MinConns = 2
	cfg.MaxConnIdleTime = 5 * time.Minute

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	if err := Migrate(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

// ensureDatabase creates this service's database if needed. deploy/postgres only runs on an empty
// volume, so a stack that already has data would never get it from there.
func ensureDatabase(ctx context.Context, connStr string) error {
	cfg, err := pgx.ParseConfig(connStr)
	if err != nil {
		return err
	}
	name := cfg.Database
	cfg.Database = "postgres"
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)

	var exists bool
	err = conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)`, name).Scan(&exists)
	if err != nil || exists {
		return err
	}
	_, err = conn.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{name}.Sanitize())
	return err
}

// Migrate creates the schema. search_vector holds name, brand and description, weighted like
// search_service's name^3, brand^2, description; name_vector is what autocomplete matches, as it
// only looks at the name there. The 'simple' configuration doesn't stem, like Elasticsearch's
// standard analyzer, and there is no Vietnamese configuration to use instead.
//
// fastupdate=off: by default GIN keeps new entries in a pending list that every query scans until
// autovacuum runs, so the same query would get faster at some point during a test.
//
// search_terms is the list of every indexed word, which Elasticsearch keeps by itself. Fuzzy search
// needs it to turn a typo into the words that exist (see repos).
func Migrate(ctx context.Context, db *pgxpool.Pool) error {
	_, err := db.Exec(ctx, `
		CREATE EXTENSION IF NOT EXISTS pg_trgm;
		CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;

		CREATE TABLE IF NOT EXISTS products (
			id            TEXT PRIMARY KEY,
			name          TEXT NOT NULL,
			description   TEXT NOT NULL DEFAULT '',
			brand         TEXT NOT NULL DEFAULT '',
			cate_id       INTEGER NOT NULL DEFAULT 0,
			cate_name     TEXT NOT NULL DEFAULT '',
			price         NUMERIC(15, 2) NOT NULL DEFAULT 0,
			type          TEXT NOT NULL DEFAULT '',
			state         INTEGER NOT NULL DEFAULT 0,
			images        JSONB,
			upgrade       JSONB,
			created_at    TIMESTAMPTZ NOT NULL,
			updated_at    TIMESTAMPTZ NOT NULL,
			search_vector TSVECTOR GENERATED ALWAYS AS (
				setweight(to_tsvector('simple', name), 'A') ||
				setweight(to_tsvector('simple', brand), 'B') ||
				setweight(to_tsvector('simple', description), 'C')
			) STORED,
			name_vector   TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', name)) STORED
		);
		CREATE INDEX IF NOT EXISTS idx_products_search_vector ON products USING GIN (search_vector) WITH (fastupdate = off);
		CREATE INDEX IF NOT EXISTS idx_products_name_vector ON products USING GIN (name_vector) WITH (fastupdate = off);
		CREATE INDEX IF NOT EXISTS idx_products_brand ON products (brand);

		CREATE TABLE IF NOT EXISTS search_terms (
			word TEXT PRIMARY KEY
		);
		CREATE INDEX IF NOT EXISTS idx_search_terms_trigram ON search_terms USING GIN (word gin_trgm_ops) WITH (fastupdate = off);
		CREATE INDEX IF NOT EXISTS idx_search_terms_length ON search_terms (length(word));
	`)
	return err
}
