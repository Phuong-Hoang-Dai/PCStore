package repos

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"
	"unicode"

	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/model"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/service"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Each query here does what its counterpart in search_service's elasticProductRepos.go does, so
// that comparing them measures the database. Only the ranking can't be the same: ts_rank doesn't
// use BM25, so the matches are the same but their order differs.

// autoCompleteSize is what search_service gets by not setting a size: Elasticsearch's default.
const autoCompleteSize = 10

// rankWeights are ts_rank's weights for the labels {D, C, B, A} that db.Migrate gives description,
// brand and name: 1 : 2 : 3, like search_service's boosts.
const rankWeights = `'{0, 0.33, 0.67, 1}'`

// productDoc builds the response's product in the database, as Elasticsearch returns _source.
const productDoc = `json_build_object(
	'id', p.id, 'name', p.name, 'description', p.description, 'brand', p.brand,
	'cate', json_build_object('id', p.cate_id, 'name', p.cate_name),
	'price', p.price, 'type', p.type, 'state', p.state, 'images', p.images, 'upgrade', p.upgrade,
	'created_at', p.created_at, 'updated_at', p.updated_at)`

// fuzzyTerms1 finds the indexed words within one edit of a token ($1), or one swap of neighbouring
// letters away ($2), like fuzziness 1. Elasticsearch's automaton has no equivalent here, so this is
// its cost for SQL: levenshtein has to check each candidate word. The trigram index narrows them
// down for longer tokens; from 5 letters on, one edit always leaves similarity above % 's default
// threshold of 0.3. Shorter tokens share too few trigrams, but few indexed words are that short.
const fuzzyTerms1 = `
	SELECT s.word FROM search_terms s WHERE s.word = ANY($2::text[])
	UNION
	SELECT w.word FROM unnest($1::text[]) AS t(token) CROSS JOIN LATERAL (
		SELECT s.word FROM search_terms s
		WHERE length(t.token) >= 5 AND s.word % t.token AND levenshtein(s.word, t.token) <= 1
		UNION ALL
		SELECT s.word FROM search_terms s
		WHERE length(t.token) < 5
			AND length(s.word) BETWEEN length(t.token) - 1 AND length(t.token) + 1
			AND levenshtein(s.word, t.token) <= 1
	) w`

// fuzzyTerms2 is fuzziness 2, for autocomplete's finished words ($1). Two edits leave too few
// shared trigrams at any length, so this one always has to check every word of a similar length.
const fuzzyTerms2 = `
	SELECT DISTINCT s.word FROM unnest($1::text[]) AS t(token)
	JOIN search_terms s ON length(s.word) BETWEEN length(t.token) - 2 AND length(t.token) + 2
		AND levenshtein_less_equal(s.word, t.token, 2) <= 2`

// filterColumns and sortColumns turn the request's field names, which are Elasticsearch's, into
// columns. They end up in the SQL, so a name that isn't listed here is refused.
var filterColumns = map[string]string{
	"brand":             "p.brand",
	"brand.keyword":     "p.brand",
	"type":              "p.type",
	"type.keyword":      "p.type",
	"cate.name":         "p.cate_name",
	"cate.name.keyword": "p.cate_name",
	"cate.id":           "p.cate_id",
	"state":             "p.state",
}

var sortColumns = map[string]string{
	"price":         "p.price",
	"created_at":    "p.created_at",
	"updated_at":    "p.updated_at",
	"state":         "p.state",
	"name.keyword":  "p.name",
	"brand.keyword": "p.brand",
}

type pgProductRepo struct {
	db *pgxpool.Pool
}

// NewPgProductRepo builds a Postgres-backed product repository.
func NewPgProductRepo(db *pgxpool.Pool) service.ProductRepos {
	if db == nil {
		panic("postgres pool must not be nil")
	}
	return &pgProductRepo{db: db}
}

// Index inserts or replaces a single product. When p.Id is empty the database generates one; the
// effective id is returned either way.
func (r *pgProductRepo) Index(ctx context.Context, p model.Product) (string, error) {
	ids, err := r.upsert(ctx, []model.Product{p})
	if err != nil {
		log.Println(fmt.Errorf("index a product: %w", err))
		return "", err
	}
	return ids[0], nil
}

// BulkIndex indexes many products in a single statement.
func (r *pgProductRepo) BulkIndex(ctx context.Context, products []model.Product) error {
	if len(products) == 0 {
		return nil
	}
	if _, err := r.upsert(ctx, products); err != nil {
		log.Println(fmt.Errorf("bulk index products: %w", err))
		return err
	}
	// So the next query is planned for the new data, not when autovacuum gets to it.
	_, err := r.db.Exec(ctx, `ANALYZE products, search_terms`)
	return err
}

// upsert writes the products and adds their words to search_terms, in one transaction. Words of a
// product that later changes stay in search_terms, where they do no harm: they just match nothing.
func (r *pgProductRepo) upsert(ctx context.Context, products []model.Product) (ids []string, err error) {
	for i := range products {
		stampTimes(&products[i])
	}
	data, err := json.Marshal(products)
	if err != nil {
		return nil, err
	}

	rows, err := r.db.Query(ctx, `
		WITH upserted AS (
			INSERT INTO products (id, name, description, brand, cate_id, cate_name, price, type, state,
				images, upgrade, created_at, updated_at)
			SELECT COALESCE(NULLIF(e->>'id', ''), gen_random_uuid()::text), e->>'name', e->>'description',
				e->>'brand', (e->'cate'->>'id')::int, e->'cate'->>'name', (e->>'price')::numeric, e->>'type',
				(e->>'state')::int, e->'images', e->'upgrade', (e->>'created_at')::timestamptz,
				(e->>'updated_at')::timestamptz
			FROM jsonb_array_elements($1::jsonb) AS e
			ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
				brand = EXCLUDED.brand, cate_id = EXCLUDED.cate_id, cate_name = EXCLUDED.cate_name,
				price = EXCLUDED.price, type = EXCLUDED.type, state = EXCLUDED.state, images = EXCLUDED.images,
				upgrade = EXCLUDED.upgrade, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at
			RETURNING id, search_vector
		), words AS (
			INSERT INTO search_terms (word)
			SELECT DISTINCT unnest(tsvector_to_array(search_vector)) FROM upserted
			ON CONFLICT DO NOTHING
		)
		SELECT id FROM upserted`, data)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Delete removes a product; deleting one that was never indexed is not an error.
func (r *pgProductRepo) Delete(ctx context.Context, id string) error {
	_, err := r.db.Exec(ctx, `DELETE FROM products WHERE id = $1`, id)
	if err != nil {
		log.Println(fmt.Errorf("delete product: %w", err))
	}
	return err
}

// Search runs search_service's query in one statement: every matching product is found and ranked
// (matched), then counted, grouped by brand for the facets, and paged. An empty term matches nothing.
func (r *pgProductRepo) Search(ctx context.Context, req model.SearchRequest) (model.SearchResult, error) {
	statement, args, err := buildSearch(req)
	if err != nil {
		return model.SearchResult{}, err
	}

	result := model.SearchResult{Products: []model.Product{}, Facets: model.FacetResponse{Value: []model.FacetValueRes{}}}
	if statement == "" {
		return result, nil
	}

	var facets, page []byte
	if err := r.db.QueryRow(ctx, statement, args...).Scan(&result.Total, &facets, &page); err != nil {
		return model.SearchResult{}, err
	}
	if err := json.Unmarshal(facets, &result.Facets.Value); err != nil {
		return model.SearchResult{}, err
	}
	if err := json.Unmarshal(page, &result.Products); err != nil {
		return model.SearchResult{}, err
	}
	return result, nil
}

// AutoComplete matches the name like match_bool_prefix: the last word as a prefix, any earlier
// ones with fuzziness 2.
func (r *pgProductRepo) AutoComplete(ctx context.Context, req model.SearchRequest) (model.AutoCompleteResult, error) {
	result := model.AutoCompleteResult{Products: []model.Product{}}
	statement, args := buildAutoComplete(req)
	if statement == "" {
		return result, nil
	}

	var page []byte
	if err := r.db.QueryRow(ctx, statement, args...).Scan(&result.Total, &page); err != nil {
		return model.AutoCompleteResult{}, err
	}
	if err := json.Unmarshal(page, &result.Products); err != nil {
		return model.AutoCompleteResult{}, err
	}
	return result, nil
}

// buildSearch returns the statement and its arguments, or no statement if the term has no words.
func buildSearch(req model.SearchRequest) (string, []any, error) {
	tokens := tokenize(req.State.SearchTerm)
	if len(tokens) == 0 {
		return "", nil, nil
	}
	args := []any{tokens, transpositions(tokens)}
	arg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	conditions := ""
	for _, filter := range req.State.Filter {
		column, ok := filterColumns[filter.Name]
		if !ok {
			return "", nil, fmt.Errorf("%w: can't filter on %q", model.ErrInvalidInput, filter.Name)
		}
		// Every value must match, as each is its own term query in search_service.
		for _, value := range filter.FilterValue {
			conditions += fmt.Sprintf(" AND %s::text = %s", column, arg(value))
		}
	}

	// A requested sort replaces relevance, which is then not computed: Elasticsearch skips scoring too.
	sortKey := "ts_rank(" + rankWeights + ", p.search_vector, (SELECT query FROM q), 1)"
	order := "m.sort_key DESC"
	if sort := req.State.Sort.Sort; sort != "" {
		column, ok := sortColumns[sort]
		if !ok {
			return "", nil, fmt.Errorf("%w: can't sort by %q", model.ErrInvalidInput, sort)
		}
		sortKey = column
		order = "m.sort_key DESC"
		if req.State.Sort.SortDirection == 1 {
			order = "m.sort_key ASC"
		}
	}

	limit := arg(req.State.ResultsPerPage)
	offset := arg((req.State.Current - 1) * req.State.ResultsPerPage)
	return `
		WITH terms AS (` + fuzzyTerms1 + `
		), q AS (
			SELECT string_agg(quote_literal(word), ' | ')::tsquery AS query FROM terms
		), matched AS MATERIALIZED (
			SELECT p.id, p.brand, ` + sortKey + ` AS sort_key
			FROM products p
			WHERE p.search_vector @@ (SELECT query FROM q)` + conditions + `
		)
		SELECT
			(SELECT count(*) FROM matched),
			COALESCE((SELECT json_agg(f) FROM (
				SELECT brand AS field, count(*) AS count FROM matched
				GROUP BY brand ORDER BY count(*) DESC, brand LIMIT 10
			) f), '[]'),
			COALESCE((SELECT json_agg(page.doc) FROM (
				SELECT ` + productDoc + ` AS doc
				FROM (` + pageOf(order, limit, offset) + `) m JOIN products p ON p.id = m.id
				ORDER BY ` + order + `, m.id
			) page), '[]')`, args, nil
}

func buildAutoComplete(req model.SearchRequest) (string, []any) {
	tokens := tokenize(req.State.SearchTerm)
	if len(tokens) == 0 {
		return "", nil
	}
	last := len(tokens) - 1
	return `
		WITH q AS (
			SELECT string_agg(term, ' | ')::tsquery AS query FROM (
				SELECT quote_literal(word) AS term FROM (` + fuzzyTerms2 + `) fuzzy
				UNION ALL
				SELECT quote_literal($2) || ':*'
			) terms
		), matched AS MATERIALIZED (
			SELECT p.id, ts_rank(p.name_vector, (SELECT query FROM q), 1) AS sort_key
			FROM products p
			WHERE p.name_vector @@ (SELECT query FROM q)
		)
		SELECT
			(SELECT count(*) FROM matched),
			COALESCE((SELECT json_agg(page.doc) FROM (
				SELECT ` + productDoc + ` AS doc
				FROM (` + pageOf("m.sort_key DESC", "$3", "0") + `) m JOIN products p ON p.id = m.id
				ORDER BY m.sort_key DESC, m.id
			) page), '[]')`, []any{tokens[:last], tokens[last], autoCompleteSize}
}

// pageOf picks the page from matched before the full rows are read. Joining first would read every
// match to throw most of them away, which took 100 ms of a 120 ms query on 10000 matches.
func pageOf(order, limit, offset string) string {
	return `SELECT m.id, m.sort_key FROM matched m ORDER BY ` + order + `, m.id LIMIT ` + limit + ` OFFSET ` + offset
}

// tokenize splits a term like Elasticsearch's standard analyzer: lowercase runs of letters and
// digits, with accents kept. Punctuation can't reach the query this way.
func tokenize(term string) []string {
	return strings.FieldsFunc(strings.ToLower(term), func(c rune) bool {
		return !unicode.IsLetter(c) && !unicode.IsDigit(c) && !unicode.IsMark(c)
	})
}

// transpositions returns the tokens with each pair of neighbouring letters swapped. Elasticsearch
// counts a swap as one edit, levenshtein as two, so "gmaing" would otherwise not find "gaming".
func transpositions(tokens []string) []string {
	swapped := []string{}
	for _, token := range tokens {
		letters := []rune(token)
		for i := 0; i+1 < len(letters); i++ {
			if letters[i] == letters[i+1] {
				continue
			}
			letters[i], letters[i+1] = letters[i+1], letters[i]
			swapped = append(swapped, string(letters))
			letters[i], letters[i+1] = letters[i+1], letters[i]
		}
	}
	return swapped
}

func stampTimes(p *model.Product) {
	now := time.Now()
	if p.CreatedAt.IsZero() {
		p.CreatedAt = now
	}
	if p.UpdatedAt.IsZero() {
		p.UpdatedAt = now
	}
}
