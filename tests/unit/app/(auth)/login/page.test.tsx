// @vitest-environment happy-dom

/**
 * Login Page Tests
 *
 * Tests the login page component that serves as the main authentication entry point.
 *
 * Test Coverage:
 * - Page renders without crashing
 * - Metadata (title and description)
 * - LoginForm component rendering
 * - Sign up link navigation
 * - Password reset link navigation
 * - Welcome message and description
 * - Suspense boundary for LoginForm
 * - Card structure and layout
 * - Join-the-waitlist link (invite_only + a waitlist config; §125 t-978)
 *
 * @see app/(auth)/login/page.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import LoginPage, { generateMetadata } from '@/app/(auth)/login/page';
import { isInviteOnly } from '@/lib/auth/signup-mode';
import { LoginForm } from '@/components/forms/login-form';
import { signInReturnOrigins } from '@/lib/tenancy/sign-in-return';

/**
 * Mock the LoginForm component
 *
 * The LoginForm is a client component with complex authentication logic.
 * We mock it to isolate the page component's responsibilities (layout, links, text).
 */
vi.mock('@/components/forms/login-form', () => ({
  LoginForm: vi.fn(() => <div data-testid="login-form">Login Form Mock</div>),
}));

/**
 * Mock the signup-mode seam (#463)
 *
 * Defaults to `open`, the template default, so every other test here sees the
 * stock page. The invite_only test drives it true.
 */
vi.mock('@/lib/auth/signup-mode', () => ({
  isInviteOnly: vi.fn(() => false),
}));

/**
 * Mock the sign-in return check (§140 t-1139), which reads the database
 * through the host lookup. Its own rules are tested in
 * tests/unit/lib/tenancy/sign-in-return.test.ts.
 */
vi.mock('@/lib/tenancy/sign-in-return', () => ({
  signInReturnOrigins: vi.fn(async () => []),
}));

/** The page is an async server component: resolve it, then render the tree. */
async function renderLoginPage(params: Record<string, string> = {}) {
  return LoginPage({ searchParams: Promise.resolve(params) });
}

/**
 * Test Suite: Login Page
 *
 * Tests the server component that renders the login page layout.
 */
describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks wipes call history but not implementations, so restore the
    // open-mode default explicitly.
    vi.mocked(isInviteOnly).mockReturnValue(false);
  });

  /**
   * Metadata Tests
   *
   * Tests the page metadata exported for Next.js SEO and browser tab display.
   */
  describe('metadata', () => {
    it('should have correct title', async () => {
      const metadata = await generateMetadata();
      // Assert: Title is set correctly
      expect(metadata.title).toBe('Sign In');
    });

    it('should have correct description', async () => {
      const metadata = await generateMetadata();
      // Assert: Description is set correctly
      expect(metadata.description).toBe('Sign in to your Sunrise account');
    });
  });

  /**
   * Rendering Tests
   *
   * Tests that the page renders all required elements correctly.
   */
  describe('rendering', () => {
    it('should render without crashing', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Page renders successfully
      expect(screen.getByText('Welcome back')).toBeInTheDocument();
    });

    it('should render the welcome title', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Title is displayed
      const title = screen.getByText('Welcome back');
      expect(title).toBeInTheDocument();
      expect(title.tagName).toBe('DIV'); // CardTitle renders as div
    });

    it('should render the page description', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Description text is displayed
      expect(
        screen.getByText('Enter your email and password to sign in to your account')
      ).toBeInTheDocument();
    });

    it('should render the LoginForm component', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: LoginForm is rendered
      expect(screen.getByTestId('login-form')).toBeInTheDocument();
      expect(screen.getByText('Login Form Mock')).toBeInTheDocument();
    });

    it('hands the form the origins the callbackUrl may return to (§140 t-1139)', async () => {
      vi.mocked(signInReturnOrigins).mockResolvedValueOnce([
        'https://app.example.com',
        'https://acme.example.com',
      ]);

      render(await renderLoginPage({ callbackUrl: 'https://acme.example.com/dashboard' }));

      expect(signInReturnOrigins).toHaveBeenCalledWith('https://acme.example.com/dashboard');
      expect(vi.mocked(LoginForm).mock.calls[0][0]).toEqual({
        returnOrigins: ['https://app.example.com', 'https://acme.example.com'],
      });
    });

    it('should render the login form inside a Suspense boundary', async () => {
      // Arrange & Act
      // Note: In test environment, Suspense doesn't suspend, so we just verify
      // the component renders (no fallback visible)
      render(await renderLoginPage());

      // Assert: LoginForm is rendered (Suspense doesn't block in tests)
      expect(screen.getByTestId('login-form')).toBeInTheDocument();

      // Assert: Fallback is not shown (component loaded immediately in tests)
      expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
    });
  });

  /**
   * Sign Up Link Tests
   *
   * Tests the link to the signup page for new users.
   */
  describe('sign up link', () => {
    it('should render the sign up link', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link is present
      const signUpLink = screen.getByRole('link', { name: /sign up/i });
      expect(signUpLink).toBeInTheDocument();
    });

    it('should link to the signup page', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link has correct href
      const signUpLink = screen.getByRole('link', { name: /sign up/i });
      expect(signUpLink).toHaveAttribute('href', '/signup');
    });

    it('should omit the sign up link under SIGNUP_MODE=invite_only', async () => {
      // Arrange: a deployment that only creates accounts by invitation (#463).
      // /signup redirects straight back to /login there, so the link would be a
      // round trip to nowhere.
      vi.mocked(isInviteOnly).mockReturnValue(true);

      // Act
      render(await renderLoginPage());

      // Assert: link and its prompt text are both gone
      expect(screen.queryByRole('link', { name: /sign up/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/don't have an account\?/i)).not.toBeInTheDocument();
    });

    it('should keep the password reset link under SIGNUP_MODE=invite_only', async () => {
      // invite_only closes account creation, not account recovery.
      vi.mocked(isInviteOnly).mockReturnValue(true);

      render(await renderLoginPage());

      expect(screen.getByRole('link', { name: /forgot your password\?/i })).toHaveAttribute(
        'href',
        '/reset-password'
      );
    });

    it('should render "Don\'t have an account?" text', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Prompt text is displayed
      expect(screen.getByText(/don't have an account\?/i)).toBeInTheDocument();
    });

    it('should render sign up link with primary color styling', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link has primary color class
      const signUpLink = screen.getByRole('link', { name: /sign up/i });
      expect(signUpLink.className).toContain('text-primary');
    });

    it('should render sign up link with hover underline', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link has hover underline class
      const signUpLink = screen.getByRole('link', { name: /sign up/i });
      expect(signUpLink.className).toContain('hover:underline');
    });
  });

  /**
   * Password Reset Link Tests
   *
   * Tests the link to the password reset page.
   */
  describe('password reset link', () => {
    it('should render the password reset link', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link is present
      const resetLink = screen.getByRole('link', { name: /forgot your password\?/i });
      expect(resetLink).toBeInTheDocument();
    });

    it('should link to the reset password page', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link has correct href
      const resetLink = screen.getByRole('link', { name: /forgot your password\?/i });
      expect(resetLink).toHaveAttribute('href', '/reset-password');
    });

    it('should render password reset link with muted text color', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link has muted text class
      const resetLink = screen.getByRole('link', { name: /forgot your password\?/i });
      expect(resetLink.className).toContain('text-muted-foreground');
    });

    it('should render password reset link with hover styling', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Link has hover classes
      const resetLink = screen.getByRole('link', { name: /forgot your password\?/i });
      expect(resetLink.className).toContain('hover:text-primary');
      expect(resetLink.className).toContain('hover:underline');
    });
  });

  /**
   * Layout Structure Tests
   *
   * Tests the overall card layout and organization.
   */
  describe('layout structure', () => {
    it('should render content inside a card', async () => {
      // Arrange & Act
      const { container } = render(await renderLoginPage());

      // Assert: Card structure is present
      // Note: Card components use specific class patterns
      const cardElement = container.querySelector('[class*="border"]');
      expect(cardElement).toBeInTheDocument();
    });

    it('should render card header with correct spacing', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Card header contains title and description
      const title = screen.getByText('Welcome back');
      const description = screen.getByText(
        'Enter your email and password to sign in to your account'
      );

      expect(title).toBeInTheDocument();
      expect(description).toBeInTheDocument();
    });

    it('should render card content with proper spacing', async () => {
      // Arrange & Act
      const { container } = render(await renderLoginPage());

      // Assert: CardContent has spacing class
      const cardContent = container.querySelector('[class*="space-y-4"]');
      expect(cardContent).toBeInTheDocument();
    });

    it('should render title with correct styling classes', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Title has proper size and weight classes
      const title = screen.getByText('Welcome back');
      expect(title.className).toContain('text-2xl');
      expect(title.className).toContain('font-bold');
    });

    it('should render both navigation links in separate sections', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Both links are present and separated
      const signUpLink = screen.getByRole('link', { name: /sign up/i });
      const resetLink = screen.getByRole('link', { name: /forgot your password\?/i });

      expect(signUpLink).toBeInTheDocument();
      expect(resetLink).toBeInTheDocument();
    });

    it('should center text for navigation links', async () => {
      // Arrange & Act
      const { container } = render(await renderLoginPage());

      // Assert: Text center class is applied to link containers
      const textCenterElements = container.querySelectorAll('[class*="text-center"]');
      expect(textCenterElements.length).toBeGreaterThanOrEqual(2); // At least 2 centered sections
    });

    it('should render small text size for navigation sections', async () => {
      // Arrange & Act
      const { container } = render(await renderLoginPage());

      // Assert: Small text class is applied
      const smallTextElements = container.querySelectorAll('[class*="text-sm"]');
      expect(smallTextElements.length).toBeGreaterThanOrEqual(2); // Both link sections
    });
  });

  /**
   * Accessibility Tests
   *
   * Tests accessibility features of the login page.
   */
  describe('accessibility', () => {
    it('should have title element with appropriate styling', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Title is rendered with proper classes for visual hierarchy
      const title = screen.getByText('Welcome back');
      expect(title).toBeInTheDocument();
      expect(title.className).toContain('font-bold'); // Custom class from page
      expect(title.className).toContain('tracking-tight'); // From CardTitle base
      expect(title.className).toContain('text-2xl'); // Custom class from page
    });

    it('should have accessible link text', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Links have descriptive text
      expect(screen.getByRole('link', { name: /sign up/i })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /forgot your password\?/i })).toBeInTheDocument();
    });

    it('should render all navigation links as proper anchor tags', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Both links are anchor elements
      const links = screen.getAllByRole('link');
      expect(links.length).toBe(2);
      links.forEach((link) => {
        expect(link.tagName).toBe('A');
      });
    });
  });

  /**
   * Integration Tests
   *
   * Tests how components work together in the page.
   */
  describe('integration', () => {
    it('should render all major sections together', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: All sections are present
      expect(screen.getByText('Welcome back')).toBeInTheDocument();
      expect(
        screen.getByText('Enter your email and password to sign in to your account')
      ).toBeInTheDocument();
      expect(screen.getByTestId('login-form')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /sign up/i })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /forgot your password\?/i })).toBeInTheDocument();
    });

    it('should maintain correct visual order of elements', async () => {
      // Arrange & Act
      render(await renderLoginPage());

      // Assert: Elements appear in expected order
      const container = screen.getByText('Welcome back').closest('[class*="space-y"]');
      expect(container).toBeInTheDocument();

      // Title appears before form
      const title = screen.getByText('Welcome back');
      const form = screen.getByTestId('login-form');
      expect(title.compareDocumentPosition(form)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

      // Form appears before links
      const signUpLink = screen.getByRole('link', { name: /sign up/i });
      expect(form.compareDocumentPosition(signUpLink)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });
  });
});

/**
 * Join-the-waitlist link (§125 t-978)
 *
 * The link needs both signals: sign-up is by invitation (`isInviteOnly()`) and
 * the app declared a waitlist (the config seam, pinned null in tests/setup.ts).
 * Each test installs a config with `vi.doMock`, resets the config cache, and
 * imports the page fresh so the seam is read again. The pin is restored with
 * another `vi.doMock` (never `vi.doUnmock`).
 */
describe('LoginPage — waitlist link', () => {
  const CONFIG = { consentVersion: '2026-11-01', fields: [] };

  async function renderWith(config: Record<string, unknown> | null, inviteOnly: boolean) {
    vi.resetModules();
    vi.doMock('@/lib/app/waitlist-config', () => ({ waitlistConfig: config }));
    const { __resetWaitlistConfigForTests } = await import('@/lib/waitlist/config');
    __resetWaitlistConfigForTests();
    const signupMode = await import('@/lib/auth/signup-mode');
    vi.mocked(signupMode.isInviteOnly).mockReturnValue(inviteOnly);
    const { default: Page } = await import('@/app/(auth)/login/page');
    return render(await Page({ searchParams: Promise.resolve({}) }));
  }

  afterEach(() => {
    vi.doMock('@/lib/app/waitlist-config', () => ({ waitlistConfig: null }));
  });

  it('links to "/" by default under invite_only with a waitlist', async () => {
    await renderWith(CONFIG, true);

    const link = screen.getByRole('link', { name: 'Join the waitlist' });
    expect(link).toHaveAttribute('href', '/');
    expect(screen.queryByRole('link', { name: /sign up/i })).not.toBeInTheDocument();
  });

  it('links to the configured joinPath', async () => {
    await renderWith({ ...CONFIG, joinPath: '/#waitlist' }, true);

    expect(screen.getByRole('link', { name: 'Join the waitlist' })).toHaveAttribute(
      'href',
      '/#waitlist'
    );
  });

  it('shows nothing about a waitlist under invite_only when the app has none', async () => {
    await renderWith(null, true);

    expect(screen.queryByRole('link', { name: 'Join the waitlist' })).not.toBeInTheDocument();
    expect(screen.queryByText(/by invitation/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /sign up/i })).not.toBeInTheDocument();
  });

  it('keeps the Sign up link and omits the waitlist link when sign-up is open, even with a waitlist', async () => {
    await renderWith(CONFIG, false);

    expect(screen.queryByRole('link', { name: 'Join the waitlist' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /sign up/i })).toHaveAttribute('href', '/signup');
  });
});
