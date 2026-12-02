package repos

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/model"
)

func TestTokenize(t *testing.T) {
	cases := map[string][]string{
		"PC Gaming":                 {"pc", "gaming"},
		"Core i5-12400F, RTX 4060!": {"core", "i5", "12400f", "rtx", "4060"},
		"CHƠI văn phòng":            {"chơi", "văn", "phòng"},
		"   ":                       {},
		"' OR 1=1; --":              {"or", "1", "1"},
	}
	for term, want := range cases {
		if got := tokenize(term); !slices.Equal(got, want) {
			t.Errorf("tokenize(%q) = %q, want %q", term, got, want)
		}
	}
}

func TestTranspositions(t *testing.T) {
	got := transpositions([]string{"abb", "ơa"})
	want := []string{"bab", "aơ"} // "bb" swapped is the same word, so it isn't repeated
	if !slices.Equal(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}

func searchRequest(term string) model.SearchRequest {
	return model.SearchRequest{State: model.RequestState{Current: 1, ResultsPerPage: 20, SearchTerm: term}}
}

func TestBuildSearchWithoutWordsHasNoStatement(t *testing.T) {
	statement, _, err := buildSearch(searchRequest(" -- "))
	if err != nil || statement != "" {
		t.Errorf("got statement %q, error %v", statement, err)
	}
}

// Field names go into the SQL, so only known ones may get there.
func TestBuildSearchRefusesUnknownFields(t *testing.T) {
	injection := "brand = '' OR 1=1 --"

	filtered := searchRequest("pc")
	filtered.State.Filter = []model.FilterValue{{Name: injection, FilterValue: []string{"x"}}}
	if _, _, err := buildSearch(filtered); !errors.Is(err, model.ErrInvalidInput) {
		t.Errorf("filter: got error %v, want ErrInvalidInput", err)
	}

	sorted := searchRequest("pc")
	sorted.State.Sort = model.SortValue{Sort: injection}
	if _, _, err := buildSearch(sorted); !errors.Is(err, model.ErrInvalidInput) {
		t.Errorf("sort: got error %v, want ErrInvalidInput", err)
	}
}

func TestBuildSearchKeepsValuesOutOfTheStatement(t *testing.T) {
	value := "x' OR '1'='1"
	req := searchRequest("pc")
	req.State.Filter = []model.FilterValue{{Name: "brand.keyword", FilterValue: []string{value}}}

	statement, args, err := buildSearch(req)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(statement, value) {
		t.Error("the filter value is in the statement")
	}
	if !slices.Contains(args, any(value)) {
		t.Errorf("the filter value is not in the arguments: %v", args)
	}
}

func TestBuildSearchPagesFromOne(t *testing.T) {
	req := searchRequest("pc")
	req.State.Current = 3
	_, args, err := buildSearch(req)
	if err != nil {
		t.Fatal(err)
	}
	if limit, offset := args[len(args)-2], args[len(args)-1]; limit != 20 || offset != 40 {
		t.Errorf("got limit %v, offset %v, want 20, 40", limit, offset)
	}
}

func TestBuildAutoCompleteUsesLastWordAsPrefix(t *testing.T) {
	_, args := buildAutoComplete(searchRequest("PC ga"))
	if !slices.Equal(args[0].([]string), []string{"pc"}) || args[1] != "ga" {
		t.Errorf("got finished words %v, prefix %v", args[0], args[1])
	}
}
