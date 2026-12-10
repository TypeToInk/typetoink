// Site settings. Change these to turn on payments; nothing else needs editing.
export const CONFIG = {
  // false: every feature is unlocked and a "Beta: all features free" note is shown
  paywallEnabled: false,
  // Polar (polar.sh) organization id, used to validate licence keys in the browser
  polarOrganizationId: "",
  // Polar checkout links: Pro yearly (renews every year) and Pro lifetime (one payment)
  checkoutUrlYearly: "",
  checkoutUrlLifetime: "",
  polarApiBase: "https://api.polar.sh/v1/customer-portal/license-keys",
  // each key works in a limited number of browsers (set the same limit on the Polar benefit, e.g. 3)
  activationLimit: true,
  // re-check a cached licence after this many days (offline use always keeps working)
  recheckDays: 7,

  yearlyPrice: "9.99 EUR",
  lifetimePrice: "19.99 EUR",      // launch price
  lifetimeRegular: "24.99 EUR",

  free: {
    pagesPerNote: 1,
    handwritingFonts: 1,
    pdfImportPages: 1,
    downloadsPerDay: 3,   // per browser; stops downloading a long note one page at a time
  },

  repoUrl: "https://github.com/typetoink/typetoink",
};
