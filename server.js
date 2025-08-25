const express = require('express');
const winston = require('winston');
const crypto = require('crypto');
const validator = require('validator');

const app = express();
const PORT = process.env.PORT || 3000;

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'url-shortener' },
  transports: [
    new winston.transports.Console({
      format: winston.format.simple()
    })
  ]
});


const loggingMiddleware = (req, res, next) => {
  const startTime = Date.now();
  
  res.on('finish', () => {
    const duration = Date.now() - startTime;
    logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} - ${duration}ms`);
  });
  
  next();
};

app.use(express.json());
app.use(loggingMiddleware);

const urlDatabase = new Map();
const statsDatabase = new Map();

function generateShortcode(length = 6) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function getUniqueShortcode(customShortcode = null) {
  if (customShortcode) {
    if (!/^[a-zA-Z0-9]+$/.test(customShortcode)) {
      throw new Error('Invalid shortcode format. Use alphanumeric characters only.');
    }
    if (urlDatabase.has(customShortcode)) {
      throw new Error('Shortcode already exists. Please choose a different one.');
    }
    return customShortcode;
  }
  
  let shortcode;
  do {
    shortcode = generateShortcode();
  } while (urlDatabase.has(shortcode));
  
  return shortcode;
}

function isValidUrl(url) {
  try {
    return validator.isURL(url, {
      protocols: ['http', 'https'],
      require_protocol: true
    });
  } catch (e) {
    return false;
  }
}

function calculateExpiry(validityMinutes = 30) {
  return new Date(Date.now() + validityMinutes * 60 * 1000);
}

function isExpired(expiryDate) {
  return new Date() > new Date(expiryDate);
}


function handleError(res, error, statusCode = 400) {
  logger.error(`Error: ${error.message}`);
  
  res.status(statusCode).json({
    error: true,
    message: error.message,
    timestamp: new Date().toISOString()
  });
}


app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    totalUrls: urlDatabase.size
  });
});


app.post('/shorturls', (req, res) => {
  try {
    logger.info('Creating new short URL');
    
    const { url, validity, shortcode } = req.body;
    
    if (!url) {
      return handleError(res, new Error('URL is required'), 400);
    }
    
    if (!isValidUrl(url)) {
      return handleError(res, new Error('Invalid URL format. Must include http:// or https://'), 400);
    }
    
    let validityMinutes = 30;
    if (validity !== undefined) {
      validityMinutes = parseInt(validity);
      if (isNaN(validityMinutes) || validityMinutes <= 0) {
        return handleError(res, new Error('Validity must be a positive integer representing minutes'), 400);
      }
    }
    
    let finalShortcode;
    try {
      finalShortcode = getUniqueShortcode(shortcode);
    } catch (error) {
      return handleError(res, error, 400);
    }
    
    const expiryDate = calculateExpiry(validityMinutes);
    
    const urlData = {
      originalUrl: url,
      shortcode: finalShortcode,
      expiry: expiryDate.toISOString(),
      createdAt: new Date().toISOString(),
      validity: validityMinutes
    };
    
    urlDatabase.set(finalShortcode, urlData);
    
    statsDatabase.set(finalShortcode, {
      totalClicks: 0,
      clicks: [],
      originalUrl: url,
      createdAt: urlData.createdAt,
      expiry: urlData.expiry
    });
    
    const hostname = req.get('host') || 'localhost:3000';
    const protocol = req.protocol;
    const shortLink = `${protocol}://${hostname}/${finalShortcode}`;
    
    const response = {
      shortLink: shortLink,
      expiry: expiryDate.toISOString()
    };
    
    logger.info(`Short URL created successfully: ${finalShortcode}`);
    res.status(201).json(response);
    
  } catch (error) {
    handleError(res, error, 500);
  }
});

app.get('/:shortcode', (req, res) => {
  try {
    const { shortcode } = req.params;
    
    
    if (shortcode === 'favicon.ico') {
      return res.status(404).end();
    }
    
    logger.info(`Attempting to redirect: ${shortcode}`);
    
    if (!urlDatabase.has(shortcode)) {
      return handleError(res, new Error('Shortcode not found'), 404);
    }
    
    const urlData = urlDatabase.get(shortcode);
    
    if (isExpired(urlData.expiry)) {
      logger.warn(`Attempted access to expired URL: ${shortcode}`);
      return handleError(res, new Error('Short link has expired'), 410);
    }
    
    const clickData = {
      timestamp: new Date().toISOString(),
      userAgent: req.get('User-Agent') || 'Unknown',
      referer: req.get('Referer') || 'Direct',
      ip: req.ip || 'Unknown',
      location: 'Unknown'
    };
    
    const stats = statsDatabase.get(shortcode);
    stats.totalClicks += 1;
    stats.clicks.push(clickData);
    statsDatabase.set(shortcode, stats);
    
    logger.info(`Successful redirect: ${shortcode} -> ${urlData.originalUrl}`);
    res.redirect(302, urlData.originalUrl);
    
  } catch (error) {
    handleError(res, error, 500);
  }
});

app.get('/shorturls/:shortcode', (req, res) => {
  try {
    const { shortcode } = req.params;
    
    logger.info(`Retrieving statistics for: ${shortcode}`);
    
    if (!statsDatabase.has(shortcode)) {
      return handleError(res, new Error('Shortcode not found'), 404);
    }
    
    const stats = statsDatabase.get(shortcode);
    
    const response = {
      shortcode: shortcode,
      originalUrl: stats.originalUrl,
      createdAt: stats.createdAt,
      expiry: stats.expiry,
      totalClicks: stats.totalClicks,
      clickDetails: stats.clicks.map(click => ({
        timestamp: click.timestamp,
        source: click.referer,
        userAgent: click.userAgent,
        location: click.location
      }))
    };
    
    logger.info(`Statistics retrieved successfully for: ${shortcode}`);
    res.status(200).json(response);
    
  } catch (error) {
    handleError(res, error, 500);
  }
});

app.use('*', (req, res) => {
  logger.warn(`Route not found: ${req.method} ${req.originalUrl}`);
  
  res.status(404).json({
    error: true,
    message: 'Route not found',
    timestamp: new Date().toISOString()
  });
});

app.use((err, req, res, next) => {
  logger.error(`Unhandled error: ${err.message}`);
  
  res.status(500).json({
    error: true,
    message: 'Internal server error',
    timestamp: new Date().toISOString()
  });
});

app.listen(PORT, () => {
  logger.info(`URL Shortener Microservice started on port ${PORT}`);
  console.log(`Server running on http://localhost:${PORT}`);
  console.log('Health check available at /health');
  console.log('Ready to create short URLs!');
});

process.on('SIGINT', () => {
  logger.info('Shutting down server gracefully...');
  process.exit(0);
});

module.exports = app;