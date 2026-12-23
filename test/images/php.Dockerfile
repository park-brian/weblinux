# PHP's command line on Alpine, for the page.
FROM php:8.4-cli-alpine
RUN rm -rf /usr/src /usr/local/include /usr/local/bin/phpdbg /usr/local/bin/php-cgi /usr/local/lib/php/build /usr/local/php/man
CMD ["/bin/sh"]
