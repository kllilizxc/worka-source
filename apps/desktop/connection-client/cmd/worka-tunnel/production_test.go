//go:build !worka_local_test

package main

import "testing"

func TestProductionRejectsTestTLS(t *testing.T) {
	t.Setenv("TUNWG_TEST_LOCALHOST", "true")
	if configureLocalTest() == nil {
		t.Fatal("production accepted test TLS")
	}
	t.Setenv("TUNWG_TEST_LOCALHOST", "")
	if err := configureLocalTest(); err != nil {
		t.Fatal(err)
	}
}
