import { SCRAPERS } from '../definitions';
import { exportTransactions, extendAsyncTimeout, getTestsConfig, maybeTestCompanyAPI } from '../tests/tests-utils';
import { LoginResults } from './base-scraper-with-browser';
import VisaCalScraper, {
  getLoginError,
  isAccountBlockedError,
  isInvalidPasswordError,
  waitForNavigationOrLoginError,
} from './visa-cal';

const COMPANY_ID = 'visaCal'; // TODO this property should be hard-coded in the provider
const testsConfig = getTestsConfig();

describe('VisaCal legacy scraper', () => {
  beforeAll(() => {
    extendAsyncTimeout(); // The default timeout is 5 seconds per async test, this function extends the timeout value
  });

  test('should expose login fields in scrapers constant', () => {
    expect(SCRAPERS.visaCal).toBeDefined();
    expect(SCRAPERS.visaCal.loginFields).toContain('username');
    expect(SCRAPERS.visaCal.loginFields).toContain('password');
  });

  maybeTestCompanyAPI(COMPANY_ID, config => config.companyAPI.invalidPassword)(
    'should fail on invalid user/password"',
    async () => {
      const options = {
        ...testsConfig.options,
        companyId: COMPANY_ID,
      };

      const scraper = new VisaCalScraper(options);

      const result = await scraper.scrape({ username: '971sddksmsl', password: '3f3ssdkSD3d' });

      expect(result).toBeDefined();
      expect(result.success).toBeFalsy();
      expect(result.errorType).toBe(LoginResults.InvalidPassword);
    },
  );

  maybeTestCompanyAPI(COMPANY_ID)('should scrape transactions"', async () => {
    const options = {
      ...testsConfig.options,
      companyId: COMPANY_ID,
    };

    const scraper = new VisaCalScraper(options);
    const result = await scraper.scrape(testsConfig.credentials.visaCal);
    expect(result).toBeDefined();
    const error = `${result.errorType || ''} ${result.errorMessage || ''}`.trim();
    expect(error).toBe('');
    expect(result.success).toBeTruthy();
    // uncomment to test multiple accounts
    // expect(result?.accounts?.length).toEqual(2)
    exportTransactions(COMPANY_ID, result.accounts || []);
  });
});

describe('VisaCal login errors', () => {
  const never = new Promise<never>(() => {});

  function createPage(errors: () => [server: string, field: string], navigation: Promise<unknown> = never) {
    const frame = {
      url: () => 'https://connect.cal-online.co.il/regular-login',
      evaluate: () => Promise.resolve().then(errors),
    };
    return { frames: () => [frame], waitForNavigation: () => navigation } as any;
  }

  test.each([
    ['a badly formatted username', ['', 'שם משתמש לא נכון'], true, false],
    ['wrong credentials', ['שם המשתמש או הסיסמה שהוזנו שגויים, אפשר לנסות שוב', ''], true, false],
    ['a blocked account', ['הכניסה למנוי נחסמה', ''], false, true],
    ['any other server error', ['לצערנו לא ניתן לקבל שירות', ''], false, false],
  ])('classifies %s', async (_, shown, invalidPassword, accountBlocked) => {
    const error = await getLoginError(createPage(() => shown as [string, string]));

    expect(error).not.toBeNull();
    expect(isInvalidPasswordError(error)).toBe(invalidPassword);
    expect(isAccountBlockedError(error)).toBe(accountBlocked);
  });

  test('reports no error for a clean form, a missing frame, or a frame that went away', async () => {
    const detached = createPage(() => {
      throw new Error('Attempted to use detached Frame');
    });

    expect(await getLoginError(createPage(() => ['', '']))).toBeNull();
    expect(await getLoginError({ frames: () => [] } as any)).toBeNull();
    expect(await getLoginError(detached)).toBeNull();
    expect(isInvalidPasswordError(null)).toBe(false);
    expect(isAccountBlockedError(null)).toBe(false);
  });

  test('stops waiting for the navigation when a login error appears', async () => {
    let checks = 0;
    const page = createPage(() => {
      checks += 1;
      return checks < 3 ? ['', ''] : ['הכניסה למנוי נחסמה', ''];
    });

    expect(await waitForNavigationOrLoginError(page, 1)).toEqual({ source: 'server', message: 'הכניסה למנוי נחסמה' });
  });

  test('returns null once the page navigated', async () => {
    const navigation = new Promise(resolve => {
      setTimeout(() => resolve(undefined), 10);
    });

    expect(
      await waitForNavigationOrLoginError(
        createPage(() => ['', ''], navigation),
        1,
      ),
    ).toBeNull();
  });

  test('still fails with the navigation timeout when no error is shown', async () => {
    const navigation = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Navigation timeout')), 10);
    });

    await expect(
      waitForNavigationOrLoginError(
        createPage(() => ['', ''], navigation),
        1,
      ),
    ).rejects.toThrow('Navigation timeout');
  });
});
