// @vitest-environment happy-dom

/**
 * Admin User Profile Page Tests
 *
 * Tests the admin user profile page (read-only view) Server Component.
 *
 * Test Coverage:
 * - Page renders with complete user data
 * - Page renders with minimal user data (optional fields missing)
 * - Shows correct verification badge (Verified/Unverified)
 * - Shows bio section only when bio is present
 * - Displays "Not set" for missing optional fields
 * - Displays correct navigation links
 * - Shows user initials in avatar fallback
 * - Handles notFound when session is missing
 * - Handles notFound when the user does not exist (404, or an id the API
 *   rejects with 400) — and only then: any other failure throws to the error
 *   boundary instead of reading as a missing user (#518)
 * - Generates correct metadata
 *
 * Only `serverFetch` is faked: the real parser and `lib/api/server-load.ts` run.
 *
 * @see app/admin/users/[id]/page.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import AdminUserProfilePage, { generateMetadata } from '@/app/admin/users/[id]/page';
import { BreadcrumbProvider, useBreadcrumbLabels } from '@/components/admin/breadcrumb-context';
import { createMockSession } from '@/tests/types/mocks';
import { apiFailure, apiSuccess, apiIdRejected } from '@/tests/helpers/api';
import type { AdminUser } from '@/types/admin';

/** Reads what the page registered for the header strip, as the strip would. */
function StripLabels() {
  return <output data-testid="strip-labels">{JSON.stringify(useBreadcrumbLabels())}</output>;
}

/**
 * Mock dependencies
 */
// Only the network is faked: the real parseApiResponse and server-load run.
vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('next/navigation', () => ({
  unstable_rethrow: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('@/lib/auth/utils', () => ({
  getServerSession: vi.fn(),
}));

// Mock ClientDate component to avoid client-side complexity
vi.mock('@/components/ui/client-date', () => ({
  ClientDate: ({ date }: { date: Date }) => <span>{date.toLocaleDateString()}</span>,
}));

import { notFound } from 'next/navigation';
import { serverFetch } from '@/lib/api/server-fetch';
import { ServerLoadError } from '@/lib/api/server-load';
import { getServerSession } from '@/lib/auth/utils';
import { logger } from '@/lib/logging';

/**
 * Test Suite: Admin User Profile Page
 *
 * Tests the async Server Component that displays read-only user profile.
 */
describe('AdminUserProfilePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: Authenticated session
    vi.mocked(getServerSession).mockResolvedValue(
      createMockSession({
        user: { id: 'admin-id', email: 'admin@example.com', role: 'ADMIN' },
      })
    );
  });

  /**
   * Helper: Create mock user with full data
   */
  function createFullMockUser(): AdminUser {
    return {
      id: 'user-123',
      name: 'John Doe',
      email: 'john@example.com',
      emailVerified: true,
      image: 'https://example.com/avatar.jpg',
      role: 'USER',
      bio: 'This is my bio.\nMultiline text.',
      phone: '+1234567890',
      timezone: 'America/New_York',
      location: 'New York, USA',
      createdAt: new Date('2024-01-15'),
      updatedAt: new Date('2024-02-20'),
    };
  }

  /**
   * Helper: Create mock user with minimal data
   */
  function createMinimalMockUser(): AdminUser {
    return {
      id: 'user-456',
      name: 'Jane Smith',
      email: 'jane@example.com',
      emailVerified: false,
      image: null,
      role: 'USER',
      bio: null,
      phone: null,
      timezone: null,
      location: null,
      createdAt: new Date('2024-03-01'),
      updatedAt: new Date('2024-03-05'),
    };
  }

  /**
   * Helper: Mock successful API response
   */
  function mockUserApiResponse(user: AdminUser) {
    vi.mocked(serverFetch).mockResolvedValue(
      apiSuccess({
        ...user,
        createdAt: user.createdAt.toISOString(),
        updatedAt: user.updatedAt.toISOString(),
      })
    );
  }

  /**
   * Helper: Mock failed API response
   */
  function mockUserApiError(status = 404) {
    vi.mocked(serverFetch).mockResolvedValue(
      apiFailure(status, status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR')
    );
  }

  /**
   * Metadata Tests
   */
  describe('generateMetadata', () => {
    it('should generate correct metadata with user ID', async () => {
      // Arrange
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const metadata = await generateMetadata({ params });

      // Assert
      expect(metadata.title).toBe('User user-123');
      expect(metadata.description).toBe('View user profile');
    });
  });

  /**
   * Authentication Tests
   */
  describe('authentication', () => {
    it('should call notFound when session is missing', async () => {
      // Arrange: No session
      vi.mocked(getServerSession).mockResolvedValue(null);
      const params = Promise.resolve({ id: 'user-123' });

      // Act & Assert
      await expect(AdminUserProfilePage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
      expect(notFound).toHaveBeenCalled(); // test-review:accept no_arg_called — callback-fired guard;
    });

    it('should fetch user data when session exists', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: the user's own endpoint was read
      expect(vi.mocked(serverFetch).mock.calls[0][0]).toBe('/api/v1/users/user-123');
    });
  });

  /**
   * User Not Found Tests
   */
  describe('user not found', () => {
    it('should call notFound when API returns 404', async () => {
      // Arrange: API returns 404
      mockUserApiError(404);
      const params = Promise.resolve({ id: 'nonexistent' });

      // Act & Assert
      await expect(AdminUserProfilePage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
      expect(notFound).toHaveBeenCalled(); // test-review:accept no_arg_called — callback-fired guard;
    });

    it('should call notFound when the API rejects the id as malformed (400)', async () => {
      vi.mocked(serverFetch).mockResolvedValue(apiIdRejected('query'));
      const params = Promise.resolve({ id: 'not-a-cuid' });

      await expect(AdminUserProfilePage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
      expect(notFound).toHaveBeenCalled(); // test-review:accept no_arg_called — callback-fired guard;
    });
  });

  /**
   * A failed load is a failure, not a missing user (#518)
   */
  describe('load failure', () => {
    it('throws to the error boundary, not notFound(), when the API answers 500', async () => {
      mockUserApiError(500);
      const params = Promise.resolve({ id: 'user-123' });

      await expect(AdminUserProfilePage({ params })).rejects.toBeInstanceOf(ServerLoadError);
      expect(notFound).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalled();
    });

    it('throws to the error boundary when the API answers success: false', async () => {
      vi.mocked(serverFetch).mockResolvedValue(apiFailure(200));
      const params = Promise.resolve({ id: 'user-123' });

      await expect(AdminUserProfilePage({ params })).rejects.toBeInstanceOf(ServerLoadError);
      expect(notFound).not.toHaveBeenCalled();
    });

    it('throws to the error boundary, and logs, when the fetch rejects', async () => {
      const failure = new Error('Network error');
      vi.mocked(serverFetch).mockRejectedValue(failure);
      const params = Promise.resolve({ id: 'user-123' });

      await expect(AdminUserProfilePage({ params })).rejects.toBeInstanceOf(ServerLoadError);
      expect(notFound).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure, expect.any(Object));
    });
  });

  /**
   * Rendering Tests - Full User Data
   */
  describe('rendering with full user data', () => {
    it('should render user profile with all fields', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: All data is displayed
      expect(screen.getByText('John Doe')).toBeInTheDocument();
      expect(screen.getAllByText('john@example.com').length).toBeGreaterThan(0);
      expect(screen.getByText('USER')).toBeInTheDocument();
      expect(screen.getByText('Verified')).toBeInTheDocument();
      expect(screen.getByText(/This is my bio\./)).toBeInTheDocument();
      expect(screen.getByText('+1234567890')).toBeInTheDocument();
      expect(screen.getByText('America / New York')).toBeInTheDocument();
      expect(screen.getByText('New York, USA')).toBeInTheDocument();
      expect(screen.getByText('user-123')).toBeInTheDocument();
    });

    it('should render avatar component', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Avatar section is rendered (we check for initials fallback since image loading is mocked)
      expect(screen.getByText('JD')).toBeInTheDocument();
    });

    it('should show "Verified" badge when emailVerified is true', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUser.emailVerified = true;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('Verified')).toBeInTheDocument();
      expect(screen.queryByText('Unverified')).not.toBeInTheDocument();
    });

    it('should show bio section when bio is present', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUser.bio = 'This is my bio.\nMultiline text.';
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Bio section is rendered
      expect(screen.getByText('About')).toBeInTheDocument();
      expect(screen.getByText(/This is my bio\./)).toBeInTheDocument();
    });

    it('should format timezone with slashes replaced', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUser.timezone = 'America/New_York';
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Timezone is formatted correctly
      expect(screen.getByText('America / New York')).toBeInTheDocument();
    });

    it('should display formatted dates', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Dates are rendered via ClientDate (check for presence of date strings)
      const dateElements = screen.getAllByText(/\d{1,2}\/\d{1,2}\/\d{4}/);
      expect(dateElements.length).toBeGreaterThanOrEqual(2); // createdAt and updatedAt
    });
  });

  /**
   * Rendering Tests - Minimal User Data
   */
  describe('rendering with minimal user data', () => {
    it('should render user profile with minimal fields', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Required fields are displayed
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
      expect(screen.getAllByText('jane@example.com').length).toBeGreaterThan(0);
      expect(screen.getByText('user-456')).toBeInTheDocument();
    });

    it('should show "Unverified" badge when emailVerified is false', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.emailVerified = false;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('Unverified')).toBeInTheDocument();
      expect(screen.queryByText('Verified')).not.toBeInTheDocument();
    });

    it('should not show bio section when bio is null', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.bio = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Bio section is not rendered
      expect(screen.queryByText('About')).not.toBeInTheDocument();
    });

    it('should show "Not set" for missing phone', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.phone = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Phone shows "Not set"
      const phoneLabels = screen.getAllByText('Phone');
      expect(phoneLabels.length).toBeGreaterThan(0);
      expect(screen.getAllByText('Not set').length).toBeGreaterThan(0);
    });

    it('should show "Not set" for missing location', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.location = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Location shows "Not set"
      expect(screen.getByText('Location')).toBeInTheDocument();
      expect(screen.getAllByText('Not set').length).toBeGreaterThan(0);
    });

    it('should show "Not set" for missing timezone', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.timezone = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Timezone shows "Not set"
      expect(screen.getByText('Timezone')).toBeInTheDocument();
      expect(screen.getAllByText('Not set').length).toBeGreaterThan(0);
    });

    it('should display user role correctly', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Role from user data is shown
      expect(screen.getByText('USER')).toBeInTheDocument();
    });

    it('should show avatar fallback with initials when image is null', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.image = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Initials are displayed (JS = Jane Smith)
      expect(screen.getByText('JS')).toBeInTheDocument();
    });
  });

  /**
   * Initials Generation Tests
   */
  describe('avatar initials', () => {
    it('should generate initials from first and last name', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.name = 'John Doe';
      mockUser.image = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('JD')).toBeInTheDocument();
    });

    it('should handle single name', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.name = 'Madonna';
      mockUser.image = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: First letter only
      expect(screen.getByText('M')).toBeInTheDocument();
    });

    it('should limit initials to 2 characters for long names', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.name = 'John Peter Smith Johnson';
      mockUser.image = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Only first 2 initials
      expect(screen.getByText('JP')).toBeInTheDocument();
    });

    it('should capitalize initials', async () => {
      // Arrange
      const mockUser = createMinimalMockUser();
      mockUser.name = 'john doe';
      mockUser.image = null;
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-456' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: Uppercase initials
      expect(screen.getByText('JD')).toBeInTheDocument();
    });
  });

  /**
   * Navigation Tests
   */
  describe('navigation links', () => {
    it('names the user in the header strip and draws no title of its own (#1444)', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(
        <BreadcrumbProvider>
          {Component}
          <StripLabels />
        </BreadcrumbProvider>
      );

      // Assert: the strip's label for the id segment is the user's name
      expect(screen.getByTestId('strip-labels')).toHaveTextContent(
        JSON.stringify({ 'user-123': mockUser.name })
      );
      expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    });

    it('should render "Edit User" link with correct href', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      const editLink = screen.getByRole('link', { name: /edit user/i });
      expect(editLink).toBeInTheDocument();
      expect(editLink).toHaveAttribute('href', '/admin/users/user-123/edit');
    });
  });

  /**
   * Layout and Structure Tests
   */
  describe('layout structure', () => {
    it('should render Profile Details card', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('Profile Details')).toBeInTheDocument();
    });

    it('should render System Info card', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('System Info')).toBeInTheDocument();
      expect(screen.getByText('User ID')).toBeInTheDocument();
    });

    it('should display all profile detail fields', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert: All field labels are present
      expect(screen.getByText('Email')).toBeInTheDocument();
      expect(screen.getByText('Phone')).toBeInTheDocument();
      expect(screen.getByText('Location')).toBeInTheDocument();
      expect(screen.getByText('Timezone')).toBeInTheDocument();
      expect(screen.getByText('Member Since')).toBeInTheDocument();
      expect(screen.getByText('Last Updated')).toBeInTheDocument();
    });
  });

  /**
   * Role Display Tests
   */
  describe('role display', () => {
    it('should display ADMIN role when user is admin', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUser.role = 'ADMIN';
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('ADMIN')).toBeInTheDocument();
    });

    it('should display USER role when user is regular user', async () => {
      // Arrange
      const mockUser = createFullMockUser();
      mockUser.role = 'USER';
      mockUserApiResponse(mockUser);
      const params = Promise.resolve({ id: 'user-123' });

      // Act
      const Component = await AdminUserProfilePage({ params });
      render(Component);

      // Assert
      expect(screen.getByText('USER')).toBeInTheDocument();
    });
  });
});
