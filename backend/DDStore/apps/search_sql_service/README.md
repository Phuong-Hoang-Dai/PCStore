# search_sql_service

`search_service` with Postgres in place of Elasticsearch, to compare the two. It has the same
routes, request and response bodies, and only `internal/repos` and `db` are different.

It only runs with `docker compose --profile search-bench`, isn't on the gateway, and has no RabbitMQ
consumer: on the `ProductIndex` queue it would take messages from `search_service`, as a queue gives
each message to one consumer. Its data comes from `loadtest/search-seed.js`; how to run the comparison
is in the main README.

## How each query maps to SQL

| `search_service` (Elasticsearch) | Here (Postgres) |
|---|---|
| `multi_match` on `name^3, brand^2, description` | `search_vector` (`tsvector`, weights A, B, C) with a GIN index |
| Any word may match (`operator: or`) | The words joined with `\|` in the `tsquery` |
| `fuzziness: 1`, including swapped letters | Each word expanded to the words in `search_terms` within one edit (`levenshtein`, `pg_trgm`), or one swap |
| `match_bool_prefix` on `name`, `fuzziness: 2` | `name_vector`, last word as a `:*` prefix, earlier ones within two edits |
| Exact `total`, `terms` aggregation on `brand.keyword` | `count(*)` and `GROUP BY brand` over the same matches |
| `term` filters, any field | Equality on the columns in `filterColumns` |
| `sort`, any field | The columns in `sortColumns` |

## What isn't the same

- **Ranking.** Elasticsearch uses BM25, which favours rare words. `ts_rank` has no such notion, so the
  same products match in a different order. `loadtest/search-compare.js` reports how many of the top
  10 are the same.
- **Unknown fields.** A filter or sort on a field that isn't listed gets a 400, because field names
  go into the SQL. `search_service` gets a 500 or no results from Elasticsearch.
- **`max_expansions`.** Elasticsearch stops at 50 words per typo; here there is no limit.
