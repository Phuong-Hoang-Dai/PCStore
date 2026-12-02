import { apiFetch } from "../../utils/api";
import { mappingProduct } from "./product_model";

// Through the gateway: the catalog service isn't reachable from the browser in Docker.
export const fetchProducts = async () => {
  try {
    const response = await apiFetch("/product?limit=10&offset=0");
    if (!response.ok) {
      throw new Error("Network response was not ok");
    }
    const data = await response.json();
    return data;
  } catch (error) {
    console.error("Failed to fetch products:", error);
    throw error;
  }
}

// Both search routes take this body. page starts at 1: the service fails on 0.
const searchRequest = (term: string, page: number, resultsPerPage: number): RequestInit => ({
  method: "POST",
  headers: {
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ state: { current: page, resultsPerPage, searchTerm: term } }),
});

export const searchProducts = async (term: string, page: number, resultsPerPage: number) => {
  const res = await apiFetch("/search/products/search", searchRequest(term, page, resultsPerPage));
  if (!res.ok) {
    throw new Error("Không thể tìm kiếm sản phẩm. Vui lòng thử lại.");
  }
  const data = await res.json();
  return { products: mappingProduct(data["data"]), total: data["pagination"]["total"] as number };
}

// The service ignores resultsPerPage on this route and returns up to 10, hence the slice.
export const autocompleteProducts = async (term: string, limit: number) => {
  const res = await apiFetch("/search/products/autocomplete", searchRequest(term, 1, limit));
  if (!res.ok) {
    throw new Error("Không thể lấy gợi ý tìm kiếm.");
  }
  const data = await res.json();
  return mappingProduct(data["data"]).slice(0, limit);
}
