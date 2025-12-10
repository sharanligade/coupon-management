const express = require("express");

const app = express();
app.use(express.json());

// ---------------------------
// In-memory coupon store
// ---------------------------
/**
 * Coupon schema:
 * {
 *   code: string,
 *   description: string,
 *   discountType: "FLAT" | "PERCENT",
 *   discountValue: number,
 *   maxDiscountAmount?: number,
 *   startDate: string (ISO),
 *   endDate: string (ISO),
 *   usageLimitPerUser?: number,
 *   eligibility?: {
 *     // User-based
 *     allowedUserTiers?: string[],
 *     minLifetimeSpend?: number,
 *     minOrdersPlaced?: number,
 *     firstOrderOnly?: boolean,
 *     allowedCountries?: string[],
 *
 *     // Cart-based
 *     minCartValue?: number,
 *     applicableCategories?: string[],
 *     excludedCategories?: string[],
 *     minItemsCount?: number
 *   }
 * }
 */

const coupons = []; // in-memory array

// ---------------------------
// Utility functions
// ---------------------------

function parseDate(value) {
  const d = new Date(value);
  if (isNaN(d.getTime())) {
    return null;
  }
  return d;
}

function computeCartValue(cart) {
  if (!cart || !Array.isArray(cart.items)) return 0;

  return cart.items.reduce((sum, item) => {
    const price = Number(item.unitPrice) || 0;
    const qty = Number(item.quantity) || 0;
    return sum + price * qty;
  }, 0);
}

function computeItemsCount(cart) {
  if (!cart || !Array.isArray(cart.items)) return 0;

  return cart.items.reduce((sum, item) => {
    const qty = Number(item.quantity) || 0;
    return sum + qty;
  }, 0);
}

function cartHasAnyCategory(cart, categories) {
  if (!cart || !Array.isArray(cart.items)) return false;

  const set = new Set(categories);
  return cart.items.some((item) => set.has(item.category));
}

function cartHasExcludedCategories(cart, excludedCategories) {
  if (!cart || !Array.isArray(cart.items)) return false;

  const set = new Set(excludedCategories);
  return cart.items.some((item) => set.has(item.category));
}

function isCouponEligible(coupon, user, cart, now) {
  const { eligibility = {} } = coupon;

  // 1. Date validity
  const start = parseDate(coupon.startDate);
  const end = parseDate(coupon.endDate);

  if (!start || !end) return false;
  if (now < start || now > end) return false;

  // 2. Usage limit per user
  const usageLimitPerUser = coupon.usageLimitPerUser;
  if (usageLimitPerUser != null) {
    const usageCount =
      (user && user.couponUsage && user.couponUsage[coupon.code]) || 0;
    if (usageCount >= usageLimitPerUser) {
      return false;
    }
  }

  // 3. User-based eligibility
  if (eligibility.allowedUserTiers && eligibility.allowedUserTiers.length > 0) {
    if (!user || !eligibility.allowedUserTiers.includes(user.userTier)) {
      return false;
    }
  }

  if (eligibility.minLifetimeSpend != null) {
    if (!user || (user.lifetimeSpend || 0) < eligibility.minLifetimeSpend) {
      return false;
    }
  }

  if (eligibility.minOrdersPlaced != null) {
    if (!user || (user.ordersPlaced || 0) < eligibility.minOrdersPlaced) {
      return false;
    }
  }

  if (eligibility.firstOrderOnly) {
    if (!user || (user.ordersPlaced || 0) !== 0) {
      return false;
    }
  }

  if (eligibility.allowedCountries && eligibility.allowedCountries.length > 0) {
    if (!user || !eligibility.allowedCountries.includes(user.country)) {
      return false;
    }
  }

  // 4. Cart-based eligibility
  const cartValue = computeCartValue(cart);
  const itemsCount = computeItemsCount(cart);

  if (eligibility.minCartValue != null) {
    if (cartValue < eligibility.minCartValue) return false;
  }

  if (eligibility.minItemsCount != null) {
    if (itemsCount < eligibility.minItemsCount) return false;
  }

  if (eligibility.applicableCategories && eligibility.applicableCategories.length > 0) {
    if (!cartHasAnyCategory(cart, eligibility.applicableCategories)) {
      return false;
    }
  }

  if (eligibility.excludedCategories && eligibility.excludedCategories.length > 0) {
    if (cartHasExcludedCategories(cart, eligibility.excludedCategories)) {
      return false;
    }
  }

  return true;
}

function computeDiscountAmount(coupon, cart) {
  const cartValue = computeCartValue(cart);

  if (coupon.discountType === "FLAT") {
    return Math.max(0, Math.min(cartValue, Number(coupon.discountValue) || 0));
  }

  if (coupon.discountType === "PERCENT") {
    const pct = Number(coupon.discountValue) || 0;
    let discount = (cartValue * pct) / 100;
    if (coupon.maxDiscountAmount != null) {
      discount = Math.min(discount, Number(coupon.maxDiscountAmount) || 0);
    }
    return Math.max(0, Math.min(cartValue, discount));
  }

  return 0;
}

function selectBestCoupon(eligibleCoupons, cart) {
  let best = null;

  for (const coupon of eligibleCoupons) {
    const discount = computeDiscountAmount(coupon, cart);
    const end = parseDate(coupon.endDate) || new Date(8640000000000000); // max date

    if (!best) {
      best = { coupon, discount, end };
      continue;
    }

    if (discount > best.discount) {
      best = { coupon, discount, end };
      continue;
    }

    if (discount === best.discount) {
      if (end < best.end) {
        best = { coupon, discount, end };
        continue;
      }

      if (end.getTime() === best.end.getTime()) {
        if (coupon.code < best.coupon.code) {
          best = { coupon, discount, end };
          continue;
        }
      }
    }
  }

  return best ? { coupon: best.coupon, discount: best.discount } : null;
}

// ---------------------------
// Routes
// ---------------------------

app.get("/", (req, res) => {
  res.json({
    message: "Coupon Management Service is running",
  });
});

app.post("/coupons", (req, res) => {
  const body = req.body;

  if (!body || !body.code) {
    return res.status(400).json({ error: "Coupon 'code' is required" });
  }

  const existing = coupons.find((c) => c.code === body.code);
  if (existing) {
    return res
      .status(409)
      .json({ error: `Coupon with code '${body.code}' already exists` });
  }

  if (!body.discountType || !["FLAT", "PERCENT"].includes(body.discountType)) {
    return res
      .status(400)
      .json({ error: "Invalid or missing 'discountType' (FLAT | PERCENT)" });
  }

  if (body.discountValue == null || isNaN(Number(body.discountValue))) {
    return res
      .status(400)
      .json({ error: "'discountValue' must be a number" });
  }

  if (!body.startDate || !parseDate(body.startDate)) {
    return res
      .status(400)
      .json({ error: "Invalid or missing 'startDate' (ISO string)" });
  }

  if (!body.endDate || !parseDate(body.endDate)) {
    return res
      .status(400)
      .json({ error: "Invalid or missing 'endDate' (ISO string)" });
  }

  const coupon = {
    code: body.code,
    description: body.description || "",
    discountType: body.discountType,
    discountValue: Number(body.discountValue),
    maxDiscountAmount:
      body.maxDiscountAmount != null ? Number(body.maxDiscountAmount) : undefined,
    startDate: body.startDate,
    endDate: body.endDate,
    usageLimitPerUser:
      body.usageLimitPerUser != null ? Number(body.usageLimitPerUser) : undefined,
    eligibility: body.eligibility || {},
  };

  coupons.push(coupon);

  return res.status(201).json(coupon);
});

app.get("/coupons", (req, res) => {
  res.json(coupons);
});

app.post("/best-coupon", (req, res) => {
  const { user, cart } = req.body || {};

  if (!user || !user.userId) {
    return res.status(400).json({ error: "Missing 'user' or 'user.userId'" });
  }

  if (!cart || !Array.isArray(cart.items)) {
    return res.status(400).json({ error: "Missing 'cart.items'" });
  }

  const now = new Date();

  const eligible = coupons.filter((coupon) =>
    isCouponEligible(coupon, user, cart, now)
  );

  const cartValue = computeCartValue(cart);

  if (eligible.length === 0) {
    return res.json({
      bestCoupon: null,
      discountAmount: 0,
      cartValue,
      finalPrice: cartValue,
    });
  }

  const result = selectBestCoupon(eligible, cart);
  const discountAmount = result ? result.discount : 0;
  const finalPrice = Math.max(0, cartValue - discountAmount);

  return res.json({
    bestCoupon: result.coupon,
    discountAmount,
    cartValue,
    finalPrice,
  });
});

// ---------------------------
// Server start
// ---------------------------

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Coupon Management service listening on port ${PORT}`);
});
