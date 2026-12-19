/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: ['./src/**/*.html'],
  theme: {
    extend: {
      colors: {
        primary: '#3B82F6',
        'primary-hover': '#2563EB',
        'bg-global': '#F5F7FA',
        'bg-card': '#FFFFFF',
        'text-primary': '#1A1C1E',
        'text-secondary': '#94A3B8'
      },
      fontFamily: {
        display: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif']
      },
      boxShadow: {
        card: '0 8px 30px rgb(0 0 0 / 0.04)',
        'card-hover': '0 12px 40px rgb(0 0 0 / 0.08)',
        input: '0 4px 20px rgb(0 0 0 / 0.03)',
        'input-focus': '0 8px 30px rgb(0 0 0 / 0.08)',
        button: '0 4px 14px rgb(59 130 246 / 0.35)'
      },
      borderRadius: {
        '2xl': '1rem',
        '3xl': '1.5rem',
        '4xl': '2rem'
      }
    }
  },
  plugins: [require('@tailwindcss/forms')]
};
