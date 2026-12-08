//go:build !worka_local_test

package main

import (
	"errors"
	"os"
)

func configureLocalTest() error {
	if os.Getenv("TUNWG_TEST_LOCALHOST") != "" {
		return errors.New("test TLS is disabled in production builds")
	}
	return nil
}
