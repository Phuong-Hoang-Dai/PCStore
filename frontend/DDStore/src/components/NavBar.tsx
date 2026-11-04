import { Link } from "react-router-dom";
import UserInfo from "../features/user/UserInfo";
import Cart from "../features/order/Cart";
import SearchBar from "../features/product/SearchBar";

const NavBar = () => {
  return (
    <>
      {/* On a phone the search bar takes a second row: the first is already full. */}
      <div className="bg-[#ecb996] h-27 md:h-20 w-full fixed z-1000">
        <div className="flex flex-row flex-wrap md:flex-nowrap content-start justify-between items-center h-full w-full md:w-9/10 lg:w-17/25 m-auto px-2">
          <Link to="/" className="h-15 md:h-full shrink-0">
            <img src="/logo.png" alt="DDStore" className="h-full" />
          </Link>

          <SearchBar />

          <div className="flex flex-row items-center h-15 md:h-full shrink-0">
            <UserInfo />
            <Cart />
          </div>
        </div>
      </div>
      <div className="bg-[#ecb996] h-27 md:h-20 w-full"></div>
    </>
  );
};

export default NavBar;
