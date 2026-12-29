/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./pages/**/*.{js,ts,jsx,tsx}",
    "./components/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // Secondary text on the #09090b ground. zinc-500 (4.1:1) and zinc-600
        // (2.6:1) fail WCAG AA for body-size text; these pass 4.5:1 on the page
        // and on zinc-900 cards. Large headings can still use zinc-500 (3:1 rule).
        muted: '#94949d', // 6.6:1 on #09090b
        faint: '#85858e', // 5.4:1 on #09090b, 4.8:1 on zinc-900
      },
      fontFamily: {
        sans: ['Inter', 'sans-serif'],
        mono: ['JetBrains Mono', 'monospace'],
      },
    },
  },
  plugins: [],
};
