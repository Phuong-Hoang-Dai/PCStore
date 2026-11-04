import { useEffect, useRef, useState } from "react";
import { createSearchParams, useNavigate, useSearchParams } from "react-router-dom";
import { LuSearch } from "react-icons/lu";
import { autocompleteProducts } from "./product_service";
import type { Product } from "./product_model";
import { formatVND } from "../../utils/format";

const MAX_SUGGESTIONS = 6;
const AUTOCOMPLETE_DELAY_MS = 250;

const SearchBar = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const urlTerm = searchParams.get("q") ?? "";
  const [term, setTerm] = useState(urlTerm);
  // What to suggest for: only what is being typed, not a term from the URL or a finished search.
  const [typed, setTyped] = useState("");
  const [suggestions, setSuggestions] = useState<Product[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const ref = useRef<HTMLFormElement>(null);

  // Back, forward and the logo change the search without going through this bar.
  useEffect(() => {
    setTerm(urlTerm);
  }, [urlTerm]);

  useEffect(() => {
    const value = typed.trim();
    if (!value) {
      setSuggestions([]);
      return;
    }
    // An answer to an earlier keystroke can arrive after a later one, so it is dropped.
    let isStale = false;
    const timer = setTimeout(() => {
      autocompleteProducts(value, MAX_SUGGESTIONS)
        .then((products) => {
          if (!isStale) {
            setSuggestions(products);
          }
        })
        // Suggestions are optional: pressing Enter still searches.
        .catch(() => {
          if (!isStale) {
            setSuggestions([]);
          }
        });
    }, AUTOCOMPLETE_DELAY_MS);

    return () => {
      isStale = true;
      clearTimeout(timer);
    };
  }, [typed]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  const search = (value: string) => {
    const q = value.trim();
    if (!q) {
      return;
    }
    setTerm(q);
    setTyped("");
    setIsOpen(false);
    setActive(-1);
    navigate({ pathname: "/search", search: createSearchParams({ q }).toString() });
  };

  const showSuggestions = isOpen && suggestions.length > 0;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setIsOpen(false);
      setActive(-1);
    } else if (suggestions.length > 0 && e.key === "ArrowDown") {
      e.preventDefault();
      setIsOpen(true);
      setActive((prev) => (prev + 1) % suggestions.length);
    } else if (suggestions.length > 0 && e.key === "ArrowUp") {
      e.preventDefault();
      setIsOpen(true);
      setActive((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    }
  };

  return (
    <form
      ref={ref}
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        search(showSuggestions && active >= 0 ? suggestions[active].name : term);
      }}
      className="relative order-last w-full pb-2 md:order-none md:w-auto md:flex-1 md:min-w-0 md:pb-0 md:mx-6"
    >
      <div className="flex flex-row items-center h-10 rounded-4xl bg-white shadow-sm focus-within:ring-2 focus-within:ring-[#FF7601]">
        <input
          type="text"
          role="combobox"
          aria-label="Tìm kiếm sản phẩm"
          aria-autocomplete="list"
          aria-expanded={showSuggestions}
          aria-controls="search-suggestions"
          aria-activedescendant={showSuggestions && active >= 0 ? `search-suggestion-${active}` : undefined}
          autoComplete="off"
          placeholder="Tìm kiếm sản phẩm..."
          value={term}
          onChange={(e) => {
            setTerm(e.target.value);
            setTyped(e.target.value);
            setIsOpen(true);
            setActive(-1);
          }}
          onFocus={() => setIsOpen(true)}
          onKeyDown={handleKeyDown}
          className="flex-1 min-w-0 h-full pl-4 pr-2 bg-transparent text-sm outline-none"
        />
        <button
          type="submit"
          aria-label="Tìm kiếm"
          className="h-8 w-10 mr-1 shrink-0 flex justify-center items-center rounded-4xl bg-[#FF7601] text-white cursor-pointer hover:bg-[#ff8f33]"
        >
          <LuSearch />
        </button>
      </div>
      {showSuggestions && (
        <ul
          id="search-suggestions"
          role="listbox"
          className="absolute top-full md:mt-2 left-0 w-full z-10 bg-white rounded-2xl shadow-lg overflow-hidden"
        >
          {suggestions.map((product, index) => (
            <li
              key={product.id}
              id={`search-suggestion-${index}`}
              role="option"
              aria-selected={index === active}
              onClick={() => search(product.name)}
              onMouseEnter={() => setActive(index)}
              className={`flex flex-row items-center gap-3 px-3 py-2 cursor-pointer ${
                index === active ? "bg-gray-100" : ""
              }`}
            >
              <img
                src={product.image}
                alt=""
                className="w-10 h-10 shrink-0 rounded-lg object-cover"
              />
              <div className="flex flex-col min-w-0 text-sm">
                <span className="font-medium uppercase truncate">{product.name}</span>
                <span className="text-red-600">{formatVND(product.price)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
};

export default SearchBar;
