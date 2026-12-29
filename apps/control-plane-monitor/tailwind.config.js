/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: {
          900: '#0a0a0f',
          800: '#12121a',
          700: '#1a1a25',
          600: '#22222f',
        },
        muted: '#9ca3af',
        control: {
          border: '#6b7280',
        },
        action: {
          green: '#15803d',
          'green-hover': '#166534',
          amber: '#b45309',
          'amber-hover': '#92400e',
          blue: '#1d4ed8',
          'blue-hover': '#1e40af',
          red: '#b91c1c',
          'red-hover': '#991b1b',
          purple: '#7e22ce',
          'purple-hover': '#6b21a8',
          gray: '#4b5563',
          'gray-hover': '#374151',
        },
        accent: {
          blue: '#3b82f6',
          green: '#22c55e',
          amber: '#f59e0b',
          red: '#ef4444',
          purple: '#a855f7',
          cyan: '#06b6d4',
        },
      },
      fontFamily: {
        mono: ['JetBrains Mono', 'Fira Code', 'monospace'],
      },
    },
  },
  plugins: [],
};
