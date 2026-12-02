import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AiOutlineLoading3Quarters } from "react-icons/ai";
import Pager from "../features/admin/Pager";
import ProductItem from "../features/product/ProductItem";
import type { Product } from "../features/product/product_model";
import { searchProducts } from "../features/product/product_service";

const RESULTS_PER_PAGE = 20;

// The search lives in the URL (/search?q=...&page=...), so results can be reloaded and shared, and
// the browser's back button returns to the previous search.
const Search = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const q = searchParams.get("q")?.trim() ?? "";
  const page = Math.max(parseInt(searchParams.get("page") ?? "1", 10) || 1, 1);
  const [products, setProducts] = useState<Product[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!q) {
      return;
    }
    // An answer to an earlier search can arrive after a later one, so it is dropped.
    let isStale = false;
    setIsLoading(true);
    setError("");
    searchProducts(q, page, RESULTS_PER_PAGE)
      .then((result) => {
        if (!isStale) {
          setProducts(result.products);
          setTotal(result.total);
        }
      })
      .catch((err: Error) => {
        if (!isStale) {
          setError(err.message);
        }
      })
      .finally(() => {
        if (!isStale) {
          setIsLoading(false);
        }
      });

    return () => {
      isStale = true;
    };
  }, [q, page]);

  if (!q) {
    return (
      <div className="bg-white rounded-2xl shadow p-10 text-center text-gray-500">
        Nhập từ khóa để tìm sản phẩm.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-medium break-words">Kết quả tìm kiếm cho "{q}"</h1>
      {isLoading ? (
        <div className="flex justify-center p-10">
          <AiOutlineLoading3Quarters className="animate-spin" size={32} />
        </div>
      ) : error ? (
        <p className="text-red-500 text-sm">{error}</p>
      ) : products.length === 0 ? (
        <div className="bg-white rounded-2xl shadow p-10 text-center text-gray-500">
          Không tìm thấy sản phẩm nào.
        </div>
      ) : (
        <>
          <p className="text-sm text-gray-500">{total} sản phẩm</p>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-6 lg:grid-cols-5">
            {products.map((product) => (
              <ProductItem product={product} key={product.id} />
            ))}
          </div>
          {total > RESULTS_PER_PAGE && (
            <Pager
              page={page - 1}
              hasNext={page * RESULTS_PER_PAGE < total}
              onChange={(next) => {
                setSearchParams({ q, page: String(next + 1) });
                window.scrollTo(0, 0);
              }}
            />
          )}
        </>
      )}
    </div>
  );
};

export default Search;
