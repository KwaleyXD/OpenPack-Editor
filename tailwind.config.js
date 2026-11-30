/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{vue,ts}"],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        accent: {
          100: "#d6ffbf",
          400: "#5eff00",
          500: "#00bd00",
          600: "#005c00",
          700: "#003800",
        },
        zinc: {
          100: "#f4f4f4",
          200: "#e5e5e5",
          300: "#d4d4d4",
          400: "#a1a1a1",
          500: "#717171",
          600: "#525252",
          700: "#424242",
          800: "#272727",
          900: "#181818",
        },
      },
    },
  },
  plugins: [],
};
