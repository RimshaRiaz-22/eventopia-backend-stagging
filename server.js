/**
 * Backend server entry point.
 * Loads environment config and starts the Express app.
 */

require("dotenv").config();
const app = require("./src/app");
const { setupDatabase } = require("./src/db/initDb");

// Server port comes from environment config, with a local fallback.
const PORT = process.env.PORT || 3059;

/**
 * Starts the HTTP server and handles startup failures.
 */
async function startServer() {
  try {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://0.0.0.0:${PORT}`);
    });
  } catch (error) {
    console.error('💥 Failed to start server:', error.message);
    process.exit(1);
  }
}

startServer();