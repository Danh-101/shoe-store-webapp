import { useEffect, useRef } from 'react';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import Header from './components/layout/Header';
import Footer from './components/layout/Footer';
import HomePage from './pages/HomePage';
import ProductsPage from './pages/ProductsPage';
import ProductDetailPage from './pages/ProductDetailPage';
import CartPage from './pages/CartPage';
import CheckoutPage from './pages/CheckoutPage';
import OrderSuccessPage from './pages/OrderSuccessPage';
import OrderLookupPage from './pages/OrderLookupPage';
import PaymentResultPage from './pages/PaymentResultPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import ForgotPasswordPage from './pages/ForgotPasswordPage';
import ResetPasswordPage from './pages/ResetPasswordPage';
import AccountPage from './pages/AccountPage';
import ChangePasswordPage from './pages/ChangePasswordPage';
import MemberOrdersPage from './pages/MemberOrdersPage';
import MemberOrderDetailPage from './pages/MemberOrderDetailPage';
import MemberReviewsPage from './pages/MemberReviewsPage';
import NotFoundPage from './pages/NotFoundPage';
import RequireMember from './components/auth/RequireMember';
import { AuthProvider } from './context/AuthContext';

// Admin Imports
import { AdminProvider } from './context/AdminContext';
import RequireAdmin from './components/admin/layout/RequireAdmin';
import AdminLoginPage from './pages/admin/AdminLoginPage';
import AdminDashboardPage from './pages/admin/AdminDashboardPage';
import AdminOrdersPage from './pages/admin/AdminOrdersPage';
import AdminOrderDetailPage from './pages/admin/AdminOrderDetailPage';
import AdminCustomersPage from './pages/admin/AdminCustomersPage';
import AdminCustomerDetailPage from './pages/admin/AdminCustomerDetailPage';
import AdminReviewsPage from './pages/admin/AdminReviewsPage';
import AdminProductsPage from './pages/admin/AdminProductsPage';
import AdminProductCreatePage from './pages/admin/AdminProductCreatePage';
import AdminProductDetailPage from './pages/admin/AdminProductDetailPage';
import AdminBrandsPage from './pages/admin/AdminBrandsPage';
import AdminCategoriesPage from './pages/admin/AdminCategoriesPage';
import AdminAccountsPage from './pages/admin/AdminAccountsPage';

/**
 * ScrollToTop Component
 * Ensures page scrolls to top on pathname changes (e.g. /products -> /products/:slug).
 * Preserves hash anchors (e.g. /#brands) and avoids re-scrolling on query-only changes (?colorway=).
 */
function ScrollToTop() {
  const { pathname } = useLocation();
  const prevPathnameRef = useRef(pathname);

  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname;
      if (!window.location.hash) {
        window.scrollTo(0, 0);
      }
    }
  }, [pathname]);

  return null;
}

function AppContent() {
  const location = useLocation();
  const isAdmin = location.pathname.startsWith('/admin');

  if (isAdmin) {
    return (
      <Routes>
        <Route path="/admin/login" element={<AdminLoginPage />} />
        <Route
          path="/admin"
          element={(
            <RequireAdmin>
              <AdminDashboardPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/orders"
          element={(
            <RequireAdmin>
              <AdminOrdersPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/orders/:orderCode"
          element={(
            <RequireAdmin>
              <AdminOrderDetailPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/customers"
          element={(
            <RequireAdmin>
              <AdminCustomersPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/customers/:customerId"
          element={(
            <RequireAdmin>
              <AdminCustomerDetailPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/reviews"
          element={(
            <RequireAdmin>
              <AdminReviewsPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/products"
          element={(
            <RequireAdmin>
              <AdminProductsPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/products/new"
          element={(
            <RequireAdmin>
              <AdminProductCreatePage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/products/:productId"
          element={(
            <RequireAdmin>
              <AdminProductDetailPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/brands"
          element={(
            <RequireAdmin>
              <AdminBrandsPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/categories"
          element={(
            <RequireAdmin>
              <AdminCategoriesPage />
            </RequireAdmin>
          )}
        />
        <Route
          path="/admin/accounts"
          element={(
            <RequireAdmin>
              <AdminAccountsPage />
            </RequireAdmin>
          )}
        />
      </Routes>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#f8f8f6] text-[#121212] overflow-x-hidden">
      {/* Top Header */}
      <Header />

      {/* Routed Content Area */}
      <main className="flex-1">
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/products" element={<ProductsPage />} />
          <Route path="/products/:slug" element={<ProductDetailPage />} />
          <Route path="/cart" element={<CartPage />} />
          <Route path="/checkout" element={<CheckoutPage />} />
          <Route path="/order-success/:orderCode" element={<OrderSuccessPage />} />
          <Route path="/order-lookup" element={<OrderLookupPage />} />
          <Route path="/payment-result" element={<PaymentResultPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route
            path="/account"
            element={(
              <RequireMember>
                <AccountPage />
              </RequireMember>
            )}
          />
          <Route
            path="/account/change-password"
            element={(
              <RequireMember>
                <ChangePasswordPage />
              </RequireMember>
            )}
          />
          <Route
            path="/account/orders"
            element={(
              <RequireMember>
                <MemberOrdersPage />
              </RequireMember>
            )}
          />
          <Route
            path="/account/orders/:orderCode"
            element={(
              <RequireMember>
                <MemberOrderDetailPage />
              </RequireMember>
            )}
          />
          <Route
            path="/account/reviews"
            element={(
              <RequireMember>
                <MemberReviewsPage />
              </RequireMember>
            )}
          />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </main>

      {/* Storefront Footer */}
      <Footer />
    </div>
  );
}

function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <AuthProvider>
        <AdminProvider>
          <ScrollToTop />
          <AppContent />
        </AdminProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
