/**
 * Checkout page. Powers /checkout/ (loaded there as the page's only script).
 *
 * Everything on this page works with this file absent: the page is one plain
 * HTML form, and each sub-action (bump, promo, plan) is a submit button that
 * redirects it with `formaction`, so every one of them posts what is typed in
 * the boxes right now with no script involved ([8.7], [27.10]). What this
 * script adds on top is three things:
 *
 * - the credit-card fields show and hide with the selected payment method,
 *   which is the mockup's own behaviour kept verbatim;
 * - a submitted button goes busy and stops answering a second click, which is
 *   the content-loader state cart.js already establishes as this theme's
 *   pattern;
 * - a completed address block is reported as `added_shipping_info` while the
 *   buyer is still on the page, rather than only when they pay.
 *
 * The busy state is comfort, not correctness. It removes the "did that click
 * register?" second click and nothing else: a reload, a browser-level retry,
 * a second tab, or two requests minutes apart all still reach the server
 * without any click at all, and the server is the only place that can refuse
 * the duplicate. Nothing here is load-bearing for money.
 */
(function () {
  'use strict';

  // Only the "Credit card" payment method has expanded fields to show/hide;
  // PayPal/Afterpay are single-line rows with no extra inputs. Absent entirely
  // when the active adapter hosts its own card surface, which is why this
  // returns rather than assuming the group is there.
  var group = document.getElementById('payment-method-group');
  if (group) {
    var options = Array.prototype.slice.call(group.querySelectorAll('[data-select-option]'));
    var panel = group.querySelector('[data-payment-panel="card"]');

    var sync = function () {
      var selected = options.filter(function (o) { return o.getAttribute('aria-pressed') === 'true'; })[0];
      panel.classList.toggle('hidden', !selected || selected.getAttribute('data-payment') !== 'card');
    };

    options.forEach(function (option) {
      option.addEventListener('click', sync);
    });
    sync();
  }

  // The card box used to accept an unbounded string, so a buyer could type
  // their number twice and only find out at the provider. This caps what can
  // be typed and groups the digits the way a card is printed; the enforced
  // rule is the server's (src/checkout/card-number.ts),
  // because a script that never runs must not be what stands between a
  // malformed number and a charge attempt.
  //
  // No Luhn check here either, for the reason the server does not do one:
  // providers issue sandbox numbers that fail it on purpose.
  /**
   * Replace a field's value with its formatted form, keeping the caret beside
   * the same digit. A caret that was at the end stays at the end, so an
   * inserted separator is stepped over.
   */
  function reformat(input, formatted) {
    if (formatted === input.value) return;

    var atEnd = (input.selectionStart || 0) >= input.value.length;
    var before = input.value.slice(0, input.selectionStart || 0).replace(/\D/g, '').length;
    input.value = formatted;

    var caret = formatted.length;
    if (!atEnd) {
      caret = 0;
      for (var seen = 0; caret < formatted.length && seen < before; caret++) {
        if (/\d/.test(formatted[caret])) seen++;
      }
    }
    input.setSelectionRange(caret, caret);
  }

  var cardNumber = document.getElementById('checkout-card-number');
  if (cardNumber) {
    // American Express prints 15 digits as 4-6-5 and everything else groups in
    // fours. 34 and 37 are Amex's issuer identifiers -- the only two.
    var AMEX = /^3[47]/;

    var formatCardNumber = function () {
      var digits = cardNumber.value.replace(/\D/g, '').slice(0, 19);
      var groups = AMEX.test(digits)
        ? [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)]
        : digits.match(/.{1,4}/g) || [];

      reformat(cardNumber, groups.filter(Boolean).join(' '));
    };

    // Rewriting the value while a key is down cancels the browser's key
    // repeat, so a held digit stopped at the first inserted space. Grouping
    // waits for the key to come up; a paste or autofill is grouped at once,
    // and a value past nineteen digits is cut back immediately.
    var keyDown = false;

    cardNumber.addEventListener('keydown', function () { keyDown = true; });
    cardNumber.addEventListener('keyup', function () {
      keyDown = false;
      formatCardNumber();
    });
    cardNumber.addEventListener('blur', function () {
      keyDown = false;
      formatCardNumber();
    });
    cardNumber.addEventListener('input', function () {
      if (!keyDown || cardNumber.value.replace(/\D/g, '').length > 19) formatCardNumber();
    });
  }

  // The expiry is written as the label prints it, `MM / YY`, with the
  // separator supplied as soon as the month is complete. The server parses
  // `/`, `-` or a space between the halves and a two- or four-digit year, so
  // this only shapes the typing.
  var cardExpiry = document.getElementById('checkout-card-expiry');
  if (cardExpiry) {
    cardExpiry.addEventListener('input', function (event) {
      var raw = cardExpiry.value;
      var month;
      var year;

      // A value that already has a separator in it (a paste, `cc-exp`
      // autofill, a typed slash) is split there. A four-digit year keeps its
      // last two digits; a third digit typed onto a complete year is dropped.
      var split = /^\s*(\d{1,2})\s*[\/\-\s]+\s*(\d{0,4})\s*$/.exec(raw);
      if (split && /[\/\-]/.test(raw)) {
        month = split[1].length === 1 ? '0' + split[1] : split[1];
        year = split[2].length === 4 ? split[2].slice(2) : split[2].slice(0, 2);
      } else {
        var digits = raw.replace(/\D/g, '').slice(0, 4);
        // No month starts with 2-9, so that digit is the whole month.
        if (/^[2-9]/.test(digits)) digits = '0' + digits.slice(0, 3);
        month = digits.slice(0, 2);
        year = digits.slice(2);
      }

      // The separator appears once the month is complete, except while
      // deleting, where re-adding it would make it impossible to backspace over.
      var deleting = /^delete/.test(event.inputType || '');
      var formatted = month.length === 2 && (year !== '' || !deleting)
        ? month + ' / ' + year
        : month;

      reformat(cardExpiry, formatted);
    });
  }

  var cardCvc = document.getElementById('checkout-card-cvc');
  if (cardCvc) {
    cardCvc.addEventListener('input', function () {
      var digits = cardCvc.value.replace(/\D/g, '').slice(0, 4);
      if (digits === cardCvc.value) return;
      cardCvc.value = digits;
    });
  }

  var form = document.querySelector('form[data-checkout-form]');
  if (!form) return;

  // The one button that places the order, told apart from the sub-actions by
  // its own hook attribute rather than by position or class — the template
  // owns which button that is, and the checkout e2e specs pin
  // the contract so an edit there cannot quietly switch this off.
  var pay = form.querySelector('[data-checkout-submit]');
  var idleLabel = pay ? (pay.textContent || '').trim() : '';
  var busyLabel = (pay && pay.getAttribute('data-busy-label')) || idleLabel;
  var placing = false;

  /**
   * Hand every control back to the buyer.
   *
   * A permanently dead Pay Now is a worse failure than the double click this
   * guards against: it strands someone in front of a payment that never
   * happened, with no way to retry. So the busy state is treated as temporary
   * in every direction — see the listeners at the bottom of this file.
   */
  function release() {
    placing = false;
    form.removeAttribute('aria-busy');

    if (pay) {
      pay.removeAttribute('aria-busy');
      pay.removeAttribute('aria-disabled');
      pay.textContent = idleLabel;
    }

    // Not the Enter-key guard: without discount codes it is disabled on purpose, so that Enter in a
    // text field submits nothing (see the template).
    form.querySelectorAll('button[type="submit"]:not([data-default-guard])').forEach(function (button) {
      button.disabled = false;
    });
  }

  // How long the placement button stays busy with nothing having happened
  // before it is handed back. A submit that never navigates leaves no event to
  // listen for — the buyer pressed Stop, or the connection dropped in a way
  // the browser did not turn into its own error page — so the only honest
  // answer is to give up waiting. Long enough that a slow card authorization
  // finishes first; short enough to be under the point where someone starts
  // hunting for a way to retry.
  var RELEASE_AFTER_MS = 30000;

  var discountBox = document.getElementById('checkout-discount');

  // ---- Discount code without a reload ------------------------------------
  // Apply and Remove post the form as the native button would, asking for
  // JSON: the server answers with every line's price after the code and the
  // totals, already formatted, so this only puts text in place. Pay Now prices
  // the code again on the server whatever is shown here. Anything unexpected
  // falls back to the native post.
  var promoBusy = false;
  var native = false;
  var canPromo = typeof window.fetch === 'function' && typeof form.requestSubmit === 'function';

  function text(selector, value, scope) {
    var node = (scope || document).querySelector(selector);
    if (node) node.textContent = value;
  }

  function show(selector, visible) {
    document.querySelectorAll(selector).forEach(function (node) {
      node.hidden = !visible;
    });
  }

  /** One message under the code box, or none: `kind` is 'success' or 'error'. */
  function message(kind, value) {
    var error = kind === 'error' && !!value;

    text('[data-promo-message-text]', kind === 'success' ? value : '');
    show('[data-promo-message="success"]', kind === 'success' && !!value);
    text('[data-promo-message="error"]', error ? value : '');
    show('[data-promo-message="error"]', error);

    if (!discountBox) return;
    if (error) {
      discountBox.setAttribute('aria-invalid', 'true');
      discountBox.setAttribute('aria-describedby', 'checkout-error-discount_code');
    } else {
      discountBox.removeAttribute('aria-invalid');
      discountBox.removeAttribute('aria-describedby');
    }
  }

  /** The Apply or Remove button and the figures it changes, busy or not. */
  function busy(button, on) {
    var label = button && button.querySelector('[data-busy-text]');
    if (button && label) {
      if (on) {
        button.setAttribute('data-idle-label', label.textContent);
        label.textContent = button.getAttribute('data-busy-label') || label.textContent;
        button.setAttribute('aria-busy', 'true');
        button.setAttribute('aria-disabled', 'true');
      } else {
        label.textContent = button.getAttribute('data-idle-label') || label.textContent;
        button.removeAttribute('aria-busy');
        button.removeAttribute('aria-disabled');
      }
    }

    document.querySelectorAll('[data-promo-busy]').forEach(function (node) {
      if (on) node.setAttribute('aria-busy', 'true');
      else node.removeAttribute('aria-busy');
    });
  }

  function render(pricing) {
    pricing.lines.forEach(function (line) {
      var row = document.querySelector('[data-line="' + CSS.escape(line.slug) + '"]');
      if (!row) return;
      text('[data-line-total]', line.total, row);
      text('[data-line-original]', line.line_total, row);
      var original = row.querySelector('[data-line-original]');
      if (original) original.hidden = line.discount_cents === 0;
    });

    var code = pricing.promotion ? pricing.promotion.code : '';
    text('[data-promo-code]', code);
    show('[data-promo-applied]', pricing.applied);

    text('[data-total-subtotal]', pricing.totals.subtotal);
    text('[data-total-discount]', '\u2212' + pricing.totals.discount);
    text('[data-total-discount-code]', code ? ' \u2022 ' + code : '');
    show('[data-total-discount-row]', pricing.totals.discount_cents > 0);
    text('[data-total]', pricing.totals.total);

    message(pricing.accepted ? 'success' : 'error', pricing.notice || '');

    // The provider's card form is told the new amount (payment-<provider>.js).
    var surface = document.getElementById('payment-provider-surface');
    if (surface) surface.setAttribute('data-amount', String(pricing.totals.total_cents));
    form.dispatchEvent(new CustomEvent('checkout:totals', { detail: { amountCents: pricing.totals.total_cents } }));
  }

  function promo(submitter) {
    var url = submitter.formAction;
    var removing = submitter.hasAttribute('data-promo-remove');
    // Enter in the box arrives through the hidden default button, so the
    // spinner goes on the visible button for the same action.
    var button = removing
      ? form.querySelector('[data-promo-remove]')
      : form.querySelector('[data-promo-apply]:not([data-default-guard])');

    promoBusy = true;
    message(null, '');
    busy(button, true);

    function settle() {
      promoBusy = false;
      busy(button, false);
    }

    fetch(url, {
      method: 'POST',
      body: new URLSearchParams(new FormData(form)),
      headers: { 'Accept': 'application/json', 'X-Requested-With': 'fetch' },
      credentials: 'same-origin'
    }).then(function (response) {
      if (!response.ok) return Promise.reject(response.status);
      return response.json();
    }).then(function (pricing) {
      if (!pricing || !pricing.totals || !Array.isArray(pricing.lines)) {
        return Promise.reject('not the summary');
      }

      settle();
      render(pricing);

      // An applied code empties the box and moves to its Remove button; a
      // refused one keeps what was typed, so a typo is one edit away.
      if (pricing.applied && !removing) {
        if (discountBox) discountBox.value = '';
        var remove = form.querySelector('[data-promo-remove]');
        if (remove) remove.focus();
      } else if (discountBox) {
        discountBox.focus();
      }
    }).catch(function () {
      settle();
      native = true;
      form.requestSubmit(submitter);
    });
  }

  form.addEventListener('submit', function (event) {
    // Which button was pressed is the whole question here, and `submitter` is
    // the only thing that answers it. Where it is missing the guard sits out
    // entirely rather than guessing: no enhancement is the correct degradation,
    // and guessing wrong would either dead-end a sub-action or let a keystroke
    // trip the placement state.
    var submitter = event.submitter;
    if (!submitter) return;

    // Applying an empty discount box has nothing to send. That includes Enter pressed in any text
    // field, which arrives through the hidden default button that applies a code; staying put keeps
    // the buyer where they were instead of reloading the page.
    if (submitter.hasAttribute('data-promo-apply') && discountBox && discountBox.value.trim() === '') {
      event.preventDefault();
      if (submitter.getAttribute('aria-hidden') !== 'true') discountBox.focus();
      return;
    }

    var isPromo = submitter.hasAttribute('data-promo-apply') || submitter.hasAttribute('data-promo-remove');
    if (isPromo && canPromo && !native) {
      event.preventDefault();
      if (!promoBusy) promo(submitter);
      return;
    }
    native = false;

    if (submitter === pay) {
      // Second click on an already-busy Pay Now: swallowed here rather than by
      // a `disabled` attribute, because disabling the button moves focus off
      // it and takes the announcement of its new label with it.
      if (placing) {
        event.preventDefault();
        return;
      }

      placing = true;
      form.setAttribute('aria-busy', 'true');
      pay.setAttribute('aria-busy', 'true');

      // `aria-disabled`, not `disabled`: the button keeps focus and keeps a
      // real accessible name, so the swapped-in label is what a screen reader
      // reads out, and `aria-busy` styles the same state visually from the
      // same attribute. The refusal above is what actually blocks the click.
      pay.setAttribute('aria-disabled', 'true');
      pay.textContent = busyLabel;

      window.setTimeout(release, RELEASE_AFTER_MS);
      return;
    }

    // A sub-action. Only the button actually pressed goes dead — Pay Now and
    // the other sub-actions stay live, because a buyer waiting on a promo
    // round-trip may well want to change plan instead, and the old blanket
    // version of this took the whole page with it.
    //
    // Deferred by one tick, and it has to be. A sub-action names its target on
    // the button itself (which bump, which variant), and the browser builds
    // the request body *after* this handler returns, skipping any control that
    // is disabled by then — disabling here and now would post the form with no
    // idea which button was pressed. A double click is still swallowed: the
    // timeout runs long before a second click can land. It matters most for
    // the bump, which toggles: posted twice, it adds and then removes itself.
    form.setAttribute('aria-busy', 'true');
    window.setTimeout(function () {
      submitter.disabled = true;
    }, 0);
  });

  // Restoring this page from the back/forward cache replays the DOM exactly as
  // it was left — mid-submit, busy, refusing clicks — while the buyer is
  // looking at a live page and expecting to be able to act on it. The same
  // goes for a history move that never rebuilds the document. Both hand
  // everything back; on a first, ordinary load this is a no-op.
  window.addEventListener('pageshow', release);
  window.addEventListener('popstate', release);

  // A provider-hosted card form (payment-<provider>.js) holds the submit while its own script
  // tokenizes the card, and hands Pay Now back through this event when it refuses -- an incomplete
  // card number, say -- rather than leaving it busy for the full timeout.
  form.addEventListener('checkout:release', release);
})();

// The billing name starts as the delivery name and follows it while the buyer types, because for
// most buyers the two are the same person. The moment the buyer edits a billing name themselves it
// stops following, so what they typed is never overwritten. A billing name that already differs on
// load (a re-rendered page after a validation error) is theirs and is left alone. The fields stay
// editable: the cardholder is often someone else, and without script nothing would ever fill them.
(function () {
  'use strict';

  var toggle = document.getElementById('checkout-billing-different');

  [
    ['checkout-first-name', 'checkout-billing-first-name'],
    ['checkout-last-name', 'checkout-billing-last-name'],
  ].forEach(function (ids) {
    var source = document.getElementById(ids[0]);
    var target = document.getElementById(ids[1]);
    if (!source || !target) return;

    var following = target.value === '' || target.value === source.value;

    target.addEventListener('input', function () {
      following = false;
    });

    source.addEventListener('input', function () {
      if (following) target.value = source.value;
    });

    // Ticking the box reveals the fields already holding the delivery name.
    if (toggle) {
      toggle.addEventListener('change', function () {
        if (toggle.checked && following) target.value = source.value;
      });
    }

    // Typing the billing name back to match the delivery name hands control back.
    target.addEventListener('blur', function () {
      if (target.value === source.value) following = true;
    });
  });

  // `added_shipping_info`: once the address block is complete, tell the
  // server, which checks it against the submit's own rules and reports it
  // once per journey. Only the shipping fields and the CSRF token are sent --
  // never the whole form, which holds the card number. The check here is a
  // cheap "is everything filled in"; the server decides whether it counts.
  // Without this script the submit reports it instead.
  var form = document.querySelector('form[data-checkout-form]');
  if (!form) return;

  var shippingUrl = form.getAttribute('data-shipping-url');
  var SHIPPING_FIELDS = ['first_name', 'last_name', 'address_line', 'city', 'territory', 'postal_code'];
  var shippingSent = false;

  function shippingValue(name) {
    var field = form.elements.namedItem(name);
    return field && typeof field.value === 'string' ? field.value.trim() : '';
  }

  function reportShipping(event) {
    var target = event.target;
    if (shippingSent || !target || SHIPPING_FIELDS.indexOf(target.name) === -1) return;

    for (var i = 0; i < SHIPPING_FIELDS.length; i++) {
      if (shippingValue(SHIPPING_FIELDS[i]) === '') return;
    }
    if (!/^\d{5}(-?\d{4})?$/.test(shippingValue('postal_code'))) return;

    shippingSent = true;
    // Urlencoded rather than FormData: the server parses form posts, not multipart.
    var body = new URLSearchParams();
    body.append('_csrf', shippingValue('_csrf'));
    SHIPPING_FIELDS.forEach(function (name) { body.append(name, shippingValue(name)); });

    fetch(shippingUrl, {
      method: 'POST',
      body: body,
      headers: { 'X-Requested-With': 'fetch' },
      credentials: 'same-origin',
      keepalive: true
    }).then(function (response) {
      // Refused (a stale token, a field the server reads differently): the
      // next completed field may try again. The submit reports it regardless.
      if (!response.ok) shippingSent = false;
    }, function () {
      shippingSent = false;
    });
  }

  if (shippingUrl) {
    form.addEventListener('focusout', reportShipping);
    form.addEventListener('change', reportShipping);
  }
})();
